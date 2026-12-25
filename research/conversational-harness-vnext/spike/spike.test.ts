import { describe, expect, test } from 'bun:test';
import { MockLanguageModelV3, simulateReadableStream } from '../../../packages/core/node_modules/ai/dist/test/index.js';
import { z } from '../../../packages/core/node_modules/zod/index.js';
import {
  compileHarness,
  InMemoryDoStore,
  recoverInterruptedEffects,
  runHarnessTurn,
  UncertainEffectError,
  type CompiledAgentHarness,
} from './harness.js';

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
const stop = { unified: 'stop' as const, raw: undefined };
const toolCallsFinish = { unified: 'tool-calls' as const, raw: undefined };
function stream<T>(chunks: T[]) {
  return { stream: simulateReadableStream({ chunks, initialDelayInMs: null, chunkDelayInMs: null }) };
}

function scriptedModel(steps: Array<{ tools?: Array<{ name: string; input: Record<string, unknown> }>; text?: string }>) {
  let idx = 0;
  const seenPrompts: unknown[] = [];
  const seenTools: string[] = [];
  const model = new MockLanguageModelV3({
    doStream: async ({ prompt, tools }) => {
      seenPrompts.push(prompt);
      seenTools.push((tools ?? []).map((t) => t.name).sort().join(','));
      const current = steps[idx++];
      if (!current) throw new Error(`Unexpected extra model call #${idx}`);
      if (current.tools?.length) {
        return stream([
          ...current.tools.map((c) => ({
            type: 'tool-call' as const,
            toolCallId: `tc_${idx}_${c.name}`,
            toolName: c.name,
            input: JSON.stringify(c.input),
          })),
          { type: 'finish' as const, finishReason: toolCallsFinish, usage },
        ]);
      }
      return stream([
        { type: 'text-start' as const, id: 't' },
        { type: 'text-delta' as const, id: 't', delta: current.text ?? '' },
        { type: 'text-end' as const, id: 't' },
        { type: 'finish' as const, finishReason: stop, usage },
      ]);
    },
  });
  return { model, seenPrompts, seenTools };
}

describe('Conversational Harness vNext — Spike Verification', () => {
  test('1. Tool-boundary enforcement blocks premature & invalid commits, and enforces turn-boundary confirmation latch (zero wordlists)', async () => {
    let chargeCount = 0;
    const { model } = scriptedModel([
      // Turn 1: Adversarial model tries to commit immediately with missing fields + same-turn confirmation!
      { tools: [{ name: 'booking__confirm_booking', input: {} }] },
      // Model sees deterministic block, then supplies invalid guests=-2 and valid day="friday"
      { tools: [{ name: 'booking__update', input: { guests: -2, day: 'friday' } }] },
      // Model sees field rejection (guests must be >= 1), asks user naturally in Sinhala
      { text: 'සිකුරාදාට වෙන් කරන්න පුළුවන් — කී දෙනෙක් එනවද?' },

      // Turn 2: User says "3 දෙනෙක්" -> model updates guests=3 AND tries to self-confirm in the SAME turn!
      { tools: [{ name: 'booking__update', input: { guests: 3 } }] },
      { tools: [{ name: 'booking__confirm_booking', input: {} }] },
      // Harness blocks same-turn self-confirmation! Model presents summary to user in Sinhala.
      { text: 'සිකුරාදාට 3 දෙනෙක් සඳහා වෙන් කරන්නද? Confirm කරන්න.' },

      // Turn 3: User replies in Tamil/Singlish ("hari ehenam book karanna" / "சரி book பண்ணுங்க")
      // No wordlist needed — latch is satisfied because summary was shown on Turn 2 and state did not change!
      { tools: [{ name: 'booking__confirm_booking', input: {} }] },
      { text: 'වෙන්කිරීම සම්පූර්ණයි! Booking #BK-42.' },
    ]);

    const agent = compileHarness({
      id: 'host',
      instructions: 'Multilingual restaurant booking concierge.',
      model,
      procedures: [
        {
          id: 'booking',
          description: 'Book a restaurant table',
          stateSchema: z.object({
            day: z.enum(['friday', 'saturday', 'sunday']),
            guests: z.number().int().min(1).max(12),
          }),
          instructions: 'Collect day and guest count, present summary, then confirm.',
          actions: {
            confirm_booking: {
              description: 'Commit the table reservation',
              requiresConfirmation: true,
              effect: 'non_idempotent_write',
              completesProcedure: true,
              execute: async ({ state }) => {
                chargeCount++;
                return { bookingId: 'BK-42', ...state };
              },
            },
          },
        },
      ],
    });

    const agents = new Map<string, CompiledAgentHarness>([['host', agent]]);
    const store = new InMemoryDoStore();

    // Turn 1: premature commit & invalid guest count both blocked deterministically
    const t1 = await runHarnessTurn({ agents, defaultAgentId: 'host', store, sessionId: 's1', input: 'සිකුරාදාට table එකක් ඕනෙ' });
    expect(chargeCount).toBe(0);
    expect((t1.telemetry.toolCalls[0]!.result as any).blocked).toBe(true);
    expect((t1.telemetry.toolCalls[1]!.result as any).rejectedFields).toHaveProperty('guests');
    expect(t1.state.procedures.booking!.values).toEqual({ day: 'friday' });

    // Turn 2: same-turn self-confirm is BLOCKED by turn-boundary confirmation latch!
    const t2 = await runHarnessTurn({ agents, defaultAgentId: 'host', store, sessionId: 's1', input: '3 දෙනෙක්' });
    expect(chargeCount).toBe(0);
    expect((t2.telemetry.toolCalls[1]!.result as any).blocked).toBe(true);
    expect((t2.telemetry.toolCalls[1]!.result as any).reason).toContain('Confirmation required');
    expect(t2.state.procedures.booking!.summaryShownForHash).toBe(t2.state.procedures.booking!.stateHash);

    // Turn 3: multilingual confirmation succeeds without ANY affirm/decline wordlist!
    const t3 = await runHarnessTurn({ agents, defaultAgentId: 'host', store, sessionId: 's1', input: 'hari ehenam book karanna' });
    expect(chargeCount).toBe(1);
    expect(t3.state.procedures.booking!.completed).toBe(true);
    expect(t3.text).toContain('BK-42');
  });

  test('2. Editing a field after summary resets confirmation latch (negation / multilingual correction)', async () => {
    let committed = 0;
    const { model } = scriptedModel([
      // Turn 1: collect all fields & present summary
      { tools: [{ name: 'booking__update', input: { day: 'friday', guests: 2 } }] },
      { text: 'Friday for 2 guests — confirm?' },

      // Turn 2: User says in Tamil "வெள்ளிக்கිழமை வேண்டாம், சனிக்கිழமை போடுங்க" (Not Friday, Saturday!)
      // Model updates day=saturday AND tries to commit immediately -> latch MUST reset and block!
      { tools: [{ name: 'booking__update', input: { day: 'saturday' } }] },
      { tools: [{ name: 'booking__confirm_booking', input: {} }] },
      { text: 'சரி, சனிக்கிழமை 2 பேருக்கு மாற்றினேன் — confirm செய்யவா?' },
    ]);

    const agent = compileHarness({
      id: 'host',
      instructions: 'Concierge.',
      model,
      procedures: [
        {
          id: 'booking',
          description: 'Book table',
          stateSchema: z.object({ day: z.enum(['friday', 'saturday']), guests: z.number().int().min(1) }),
          instructions: 'Confirm before booking.',
          actions: {
            confirm_booking: {
              description: 'Confirm booking',
              requiresConfirmation: true,
              effect: 'idempotent_write',
              execute: async () => {
                committed++;
                return { ok: true };
              },
            },
          },
        },
      ],
    });
    const agents = new Map([['host', agent]]);
    const store = new InMemoryDoStore();

    await runHarnessTurn({ agents, defaultAgentId: 'host', store, sessionId: 's2', input: 'Friday for 2' });
    const t2 = await runHarnessTurn({
      agents,
      defaultAgentId: 'host',
      store,
      sessionId: 's2',
      input: 'வெள்ளிக்கිழமை வேண்டாம், சனிக்கිழமை போடுங்க',
    });

    expect(committed).toBe(0);
    expect((t2.telemetry.toolCalls[1]!.result as any).blocked).toBe(true);
    expect(t2.state.procedures.booking!.values).toEqual({ day: 'saturday', guests: 2 });
  });

  test('3. Mixed intent without "?" runs slot update + aside lookup IN PARALLEL in 2 LLM calls with 100% cache prefix stability', async () => {
    let menuLookups = 0;
    const { model, seenTools } = scriptedModel([
      // Step 1: parallel tool batch (update slot + check oat milk — NO question mark needed!)
      {
        tools: [
          { name: 'order__update', input: { day: 'friday' } },
          { name: 'check_menu', input: { query: 'oat milk' } },
        ],
      },
      // Step 2: ONE natural reply answering aside + asking remaining field
      { text: 'Yes, we have oat milk! Noted for Friday — which pastry would you like?' },
    ]);

    const agent = compileHarness({
      id: 'cafe',
      instructions: 'Café assistant.',
      model,
      tools: {
        check_menu: {
          name: 'check_menu',
          description: 'Check menu availability',
          input: z.object({ query: z.string() }),
          effect: 'read',
          execute: async ({ query }) => {
            menuLookups++;
            return { query, available: true };
          },
        },
      },
      procedures: [
        {
          id: 'order',
          description: 'Take order',
          stateSchema: z.object({ item: z.string(), day: z.string() }),
          instructions: 'Collect item and day.',
          actions: {},
        },
      ],
    });

    const store = new InMemoryDoStore();
    const res = await runHarnessTurn({
      agents: new Map([['cafe', agent]]),
      defaultAgentId: 'cafe',
      store,
      sessionId: 's3',
      input: 'friday and do you have oat milk', // intentionally NO question mark!
    });

    expect(menuLookups).toBe(1);
    expect(res.telemetry.modelCalls).toBe(2);
    expect(res.state.procedures.order!.values).toEqual({ day: 'friday' });
    expect(seenTools[0]).toBe(seenTools[1]); // Unbroken prompt cache tool prefix!
  });

  test('4. Cloudflare DO eviction crash-window: non_idempotent_write enters unknown & refuses blind double-charge', async () => {
    let paymentExecutions = 0;
    const { model } = scriptedModel([
      { tools: [{ name: 'charge_card', input: { amountUsd: 25 } }] },
    ]);

    const agent = compileHarness({
      id: 'pay',
      instructions: 'Process payments.',
      model,
      tools: {
        charge_card: {
          name: 'charge_card',
          description: 'Charge credit card',
          input: z.object({ amountUsd: z.number().positive() }),
          effect: 'non_idempotent_write',
          execute: async ({ amountUsd }) => {
            paymentExecutions++;
            return { chargeId: 'ch_999', amountUsd };
          },
        },
      },
    });

    const agents = new Map([['pay', agent]]);
    const store = new InMemoryDoStore();

    // Simulate DO isolate eviction AFTER payment succeeded remotely but BEFORE finalization!
    await expect(
      runHarnessTurn({
        agents,
        defaultAgentId: 'pay',
        store,
        sessionId: 's4',
        input: 'Charge $25',
        faultInjectAfterDispatch: () => {
          throw new Error('DO_ISOLATE_EVICTED');
        },
      }),
    ).rejects.toThrow('DO_ISOLATE_EVICTED');

    expect(paymentExecutions).toBe(1);
    expect(store.stashed.length).toBe(1); // Fiber checkpoint was stashed before dispatch!

    // Simulate `onChatRecovery()` running after DO restarts
    const recovered = recoverInterruptedEffects(store, 's4');
    expect(recovered.uncertain.length).toBe(1);
    expect(recovered.uncertain[0]!.status).toBe('unknown');

    // A subsequent turn MUST refuse blind retry with UncertainEffectError (never double-charge!)
    await expect(
      runHarnessTurn({
        agents,
        defaultAgentId: 'pay',
        store,
        sessionId: 's4',
        input: 'Did it go through?',
      }),
    ).rejects.toThrow(UncertainEffectError);

    expect(paymentExecutions).toBe(1); // Still charged ONCE, never twice!
  });
});
