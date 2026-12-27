import { describe, expect, test } from 'bun:test';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { z } from 'zod';
import {
  createRuntime,
  defineAgent,
  defineProcedure,
  defineTool,
  MemoryStore,
  readProcedureValues,
  reconcileInterruptedEffects,
  isOpenAIResponsesModel,
  type AtomicEffectLedger,
  type DurableEffectRecord,
} from '../../src/index.js';
import { SentenceAggregator } from '../../src/runtime/channels/streaming/SentenceAggregator.js';

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
const stop = { unified: 'stop' as const, raw: undefined };
const toolCallsFinish = { unified: 'tool-calls' as const, raw: undefined };
function stream<T>(chunks: T[]) {
  return { stream: simulateReadableStream({ chunks, initialDelayInMs: null, chunkDelayInMs: null }) };
}

function scriptedModel(
  steps: Array<{
    tools?: Array<{ name: string; input: Record<string, unknown> }>;
    text?: string;
  }>,
) {
  let idx = 0;
  const seenToolPrefixes: string[] = [];
  const seenStableSystems: string[] = [];
  const model = new MockLanguageModelV3({
    doStream: async ({ prompt, tools }) => {
      seenToolPrefixes.push((tools ?? []).map((t) => t.name).sort().join(','));
      const firstSys = prompt.find((m) => m.role === 'system');
      seenStableSystems.push(firstSys ? String(firstSys.content) : '');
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
  return { model, seenToolPrefixes, seenStableSystems };
}

describe('Conversational Harness vNext — Guarded Procedures & Zero-Regex Multilingual Runtime', () => {
  test('enforces Zod schema & turn-boundary confirmation latch across multilingual turns with zero wordlists', async () => {
    let commits = 0;
    const { model, seenToolPrefixes, seenStableSystems } = scriptedModel([
      // Turn 1: adversarial model tries premature commit, then submits invalid guests + valid day
      { tools: [{ name: 'booking__confirm', input: {} }] },
      { tools: [{ name: 'booking__update', input: { day: 'friday', guests: -2 } }] },
      { text: 'සිකුරාදාට වෙන් කරන්න පුළුවන් — කී දෙනෙක් එනවද?' },

      // Turn 2: model fills guests=3 AND tries to self-confirm on the SAME turn -> harness blocks!
      { tools: [{ name: 'booking__update', input: { guests: 3 } }] },
      { tools: [{ name: 'booking__confirm', input: {} }] },
      { text: 'සිකුරාදාට 3 දෙනෙක් සඳහා වෙන් කරන්නද? Confirm කරන්න.' },

      // Turn 3: user edits in Tamil -> latch resets automatically!
      { tools: [{ name: 'booking__confirm', input: { day: 'saturday' } }] },
      { text: 'சரி, சனிக்கිழமை 3 பேருக்கு மாற்றினேன் — confirm செய்யவா?' },

      // Turn 4: user confirms in Singlish ("hari ehenam book karanna") -> harness commits!
      { tools: [{ name: 'booking__confirm', input: {} }] },
      { text: 'වෙන්කිරීම සම්පූර්ණයි! Booking #BK-42.' },
    ]);

    const booking = defineProcedure({
      id: 'booking',
      description: 'Reserve a restaurant table',
      stateSchema: z.object({
        day: z.enum(['friday', 'saturday', 'sunday']),
        guests: z.number().int().min(1).max(12),
      }),
      instructions: 'Collect day and guest count, present summary, then confirm.',
      actions: {
        confirm: {
          description: 'Commit the table reservation',
          requiresConfirmation: true,
          effect: 'non_idempotent_write',
          completesProcedure: true,
          execute: async ({ state }) => {
            commits++;
            return { bookingId: 'BK-42', ...state };
          },
        },
      },
    });

    const store = new MemoryStore();
    const runtime = createRuntime({
      agents: [
        defineAgent({
          id: 'host',
          instructions: 'Multilingual restaurant booking host.',
          model,
          procedures: [booking],
        }),
      ],
      defaultAgentId: 'host',
      sessionStore: store,
      confirmationCheck: async () => true,
    });

    const sessionId = 'multilingual-booking-1';

    const t1 = await runtime.run({ sessionId, input: 'සිකුරාදාට table එකක් ඕනෙ' });
    expect(commits).toBe(0);
    expect(t1.text).toContain('සිකුරාදා');

    const t2 = await runtime.run({ sessionId, input: '3 දෙනෙක්' });
    expect(commits).toBe(0);
    expect(t2.text).toContain('Confirm');

    const t3 = await runtime.run({ sessionId, input: 'வெள்ளிக்கිழமை வேண்டாம், சனிக்கිழமை போடுங்க' });
    expect(commits).toBe(0);
    expect(t3.text).toContain('சனிக்கිழமை');

    const t4 = await runtime.run({ sessionId, input: 'hari ehenam book karanna' });
    expect(commits).toBe(1);
    expect(t4.text).toContain('BK-42');

    const runState = await runtime.getRunStore(sessionId).getRunState(sessionId);
    expect(readProcedureValues(runState!.state, 'booking')).toEqual({ day: 'saturday', guests: 3 });

    // Prompt-cache prefix invariance: byte-identical [tools, stableSystem[0]] across EVERY call!
    expect(seenToolPrefixes.every((t) => t === seenToolPrefixes[0])).toBe(true);
    expect(seenStableSystems.every((s) => s === seenStableSystems[0])).toBe(true);
  });

  test('handles punctuation-free mixed intent in parallel and atomic final-field action submission', async () => {
    let specialCalls = 0;
    let placedOrder: unknown;
    const { model, seenToolPrefixes } = scriptedModel([
      // Turn 1: "friday and do you have oat milk" (NO question mark!) -> parallel update + domain tool
      {
        tools: [
          { name: 'order__update', input: { day: 'friday' } },
          { name: 'todays_special', input: {} },
        ],
      },
      { text: 'Yes! Today’s special is a cardamom bun ($3.50). Noted Friday — want the cardamom bun?' },

      // Turn 2: "yes cardamom bun" -> atomic final field supplied directly to guarded action!
      { tools: [{ name: 'order__submit', input: { item: 'cardamom bun' } }] },
      { text: 'All set — one cardamom bun for Friday!' },
    ]);

    const runtime = createRuntime({
      agents: [
        defineAgent({
          id: 'cafe',
          instructions: 'Cafe concierge.',
          model,
          tools: {
            todays_special: defineTool({
              name: 'todays_special',
              description: 'Check today special',
              input: z.object({}),
              parallelSafe: true,
              execute: async () => {
                specialCalls++;
                return { special: 'Cardamom bun', priceUsd: 3.5 };
              },
            }),
          },
          procedures: [
            defineProcedure({
              id: 'order',
              description: 'Take bakery pickup order',
              stateSchema: z.object({ item: z.string().min(2), day: z.string().min(2) }),
              instructions: 'Collect item and day, then submit.',
              actions: {
                submit: {
                  description: 'Place the order',
                  effect: 'idempotent_write',
                  completesProcedure: true,
                  execute: async ({ state }) => {
                    placedOrder = state;
                    return { orderId: 'ord_1', ...state };
                  },
                },
              },
            }),
          ],
        }),
      ],
      defaultAgentId: 'cafe',
    });

    const sessionId = 'mixed-intent-1';
    const r1 = await runtime.run({ sessionId, input: 'friday and do you have oat milk' });
    expect(specialCalls).toBe(1);
    expect(r1.text).toContain('cardamom bun');

    const r2 = await runtime.run({ sessionId, input: 'yes cardamom bun' });
    expect(placedOrder).toEqual({ item: 'cardamom bun', day: 'friday' });
    expect(r2.text).toContain('Friday');
    expect(seenToolPrefixes.every((t) => t === seenToolPrefixes[0])).toBe(true);
  });

  test('Intl.Segmenter SentenceAggregator handles multilingual scripts without English wordlists', () => {
    const agg = new SentenceAggregator();
    const out1 = agg.push('Hello Dr. Smith. ');
    const out2 = agg.push('හෙලෝ ලෝකය. කොහොමද? ');
    const out3 = agg.push('こんにちは世界。元気ですか？');
    const tail = agg.flush();
    const all = [...out1, ...out2, ...out3, ...(tail ? [tail] : [])].join('');
    expect(all).toContain('Hello Dr. Smith.');
    expect(all).toContain('හෙලෝ ලෝකය.');
    expect(all).toContain('こんにちは世界。');
  });

  test('promptCache recognizes gpt-6+ OpenAI Responses models', () => {
    expect(isOpenAIResponsesModel({ provider: 'openai', modelId: 'gpt-6-luna' })).toBe(true);
    expect(isOpenAIResponsesModel({ provider: 'openai', modelId: 'gpt-5-mini' })).toBe(true);
    expect(isOpenAIResponsesModel({ provider: 'anthropic', modelId: 'claude-sonnet-4-5' })).toBe(false);
  });

  test('reconcileInterruptedEffects marks unfinalized non_idempotent_write as unknown', () => {
    const records: DurableEffectRecord[] = [
      { effectId: 'e1', toolName: 'charge', effectClass: 'non_idempotent_write', status: 'dispatched', updatedAt: 1 },
      { effectId: 'e2', toolName: 'reserve', effectClass: 'idempotent_write', status: 'committed', result: { ok: true }, updatedAt: 2 },
    ];
    const ledger: AtomicEffectLedger = {
      listEffects: () => records,
      markUnknown: (_s, id, now) => {
        const hit = records.find((r) => r.effectId === id);
        if (hit) {
          hit.status = 'unknown';
          hit.updatedAt = now;
        }
      },
    };
    const { uncertain, committed } = reconcileInterruptedEffects(ledger, 's1', 99);
    expect(uncertain).toHaveLength(1);
    expect(uncertain[0]!.effectId).toBe('e1');
    expect(records[0]!.status).toBe('unknown');
    expect(committed).toHaveLength(1);
  });
});
