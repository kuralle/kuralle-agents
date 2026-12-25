/**
 * Side-by-side benchmark: Conversational Harness vNext Spike vs Current Kuralle Baseline
 * on the exact 5-turn café conversation from `packages/core/examples/latency-bench/conversation.ts`.
 */
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { MockLanguageModelV3, simulateReadableStream } from '../../../packages/core/node_modules/ai/dist/test/index.js';
import { z } from '../../../packages/core/node_modules/zod/index.js';
import {
  compileHarness,
  InMemoryDoStore,
  runHarnessTurn,
  type CompiledAgentHarness,
} from './harness.js';

const delay = Number(process.env.MODEL_MS ?? 25);
const pairs = Number(process.env.PAIRS ?? 10);

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
const stop = { unified: 'stop' as const, raw: undefined };
const toolCallsFinish = { unified: 'tool-calls' as const, raw: undefined };
function stream<T>(chunks: T[]) {
  return { stream: simulateReadableStream({ chunks, initialDelayInMs: null, chunkDelayInMs: null }) };
}

const inputs = [
  "hi, I'd like to order something",
  "actually what's today's special?",
  'ok a cardamom bun then',
  'make it friday',
  'what was my last invoice?',
];

async function runSpikeOnce() {
  let turn = 0;
  let order: unknown;
  const domainToolsCalled: string[] = [];
  const offeredToolsPerCall: string[] = [];
  const stableSystemPerCall: string[] = [];

  const model = new MockLanguageModelV3({
    doStream: async ({ tools: offered, prompt }) => {
      if (delay) await sleep(delay);
      const toolNames = (offered ?? []).map((t) => t.name).sort().join(',');
      offeredToolsPerCall.push(toolNames);
      const firstSystem = prompt.find((m) => m.role === 'system');
      stableSystemPerCall.push(firstSystem ? String(firstSystem.content) : '');

      const lastRole = prompt.at(-1)?.role;
      const callTool = (calls: Array<{ name: string; input: Record<string, unknown> }>) =>
        stream([
          ...calls.map((c) => ({
            type: 'tool-call' as const,
            toolCallId: globalThis.crypto.randomUUID(),
            toolName: c.name,
            input: JSON.stringify(c.input),
          })),
          { type: 'finish' as const, finishReason: toolCallsFinish, usage },
        ]);
      const say = (text: string) =>
        stream([
          { type: 'text-start' as const, id: 't' },
          { type: 'text-delta' as const, id: 't', delta: text },
          { type: 'text-end' as const, id: 't' },
          { type: 'finish' as const, finishReason: stop, usage },
        ]);

      // Turn 0: "hi, I'd like to order something" -> 1 streaming call (NO classifier, NO silent extract!)
      if (turn === 0) return say('Sure! Which item and pickup day would you like?');

      // Turn 1: "actually what's today's special?" -> tool + 1 natural reply (2 calls, was 3!)
      if (turn === 1) {
        return lastRole === 'tool'
          ? say('Today’s special is a cardamom bun for $3.50. Would you like one, and for which day?')
          : callTool([{ name: 'todays_special', input: {} }]);
      }

      // Turn 2: "ok a cardamom bun then" -> update state + natural follow-up
      if (turn === 2) {
        return lastRole === 'tool'
          ? say('Got it, one cardamom bun! Which day works for pickup?')
          : callTool([{ name: 'order__update', input: { item: 'cardamom bun' } }]);
      }

      // Turn 3: "make it friday" -> supply final field directly to guarded action in 1 step, then reply (2 calls!)
      if (turn === 3) {
        return lastRole === 'tool'
          ? say('All set — one cardamom bun for Friday.')
          : callTool([{ name: 'order__submit', input: { day: 'friday' } }]);
      }

      // Turn 4: "what was my last invoice?" -> transfer_to_agent OR direct tool (no cold classifier!)
      if (turn === 4) {
        if (toolNames.includes('transfer_to_agent')) {
          return callTool([{ name: 'transfer_to_agent', input: { targetAgentId: 'billing', reason: 'invoice' } }]);
        }
        return lastRole === 'tool'
          ? say('Your last invoice was $18.50.')
          : callTool([{ name: 'last_invoice', input: {} }]);
      }

      return say('Done.');
    },
  });

  const concierge = compileHarness({
    id: 'concierge',
    instructions: 'You are a helpful café concierge.',
    model,
    tools: {
      todays_special: {
        name: 'todays_special',
        description: 'Get today’s special item and price',
        input: z.object({}),
        effect: 'read',
        execute: async () => {
          domainToolsCalled.push('special');
          return { special: 'Cardamom bun', priceUsd: 3.5 };
        },
      },
    },
    procedures: [
      {
        id: 'order',
        description: 'Take a bakery pickup order',
        stateSchema: z.object({
          item: z.string().min(2),
          day: z.string().min(2),
        }),
        instructions: 'Collect item and pickup day, then submit the order.',
        actions: {
          submit: {
            description: 'Submit the bakery pickup order',
            effect: 'idempotent_write',
            completesProcedure: true,
            execute: async ({ state }) => {
              order = state;
              return { orderId: 'ord_123', ...state };
            },
          },
        },
      },
    ],
    handoffs: [{ id: 'billing', description: 'Handle invoices and billing questions' }],
  });

  const billing = compileHarness({
    id: 'billing',
    instructions: 'Look up customer invoices.',
    model,
    tools: {
      last_invoice: {
        name: 'last_invoice',
        description: 'Get the customer’s most recent invoice',
        input: z.object({}),
        effect: 'read',
        execute: async () => {
          domainToolsCalled.push('invoice');
          return { invoiceUsd: 18.5 };
        },
      },
    },
  });

  const agents = new Map<string, CompiledAgentHarness>([
    ['concierge', concierge],
    ['billing', billing],
  ]);

  const store = new InMemoryDoStore();
  const sessionId = 'cafe-session-1';
  const rows: Array<{
    turn: number;
    calls: number;
    reads: number;
    writes: number;
    txs: number;
    firstMs: number;
    totalMs: number;
  }> = [];

  for (const input of inputs) {
    const r0 = store.reads;
    const w0 = store.writes;
    const t0 = store.transactions;
    const res = await runHarnessTurn({
      agents,
      defaultAgentId: 'concierge',
      store,
      sessionId,
      input,
    });
    rows.push({
      turn: turn + 1,
      calls: res.telemetry.modelCalls,
      reads: store.reads - r0,
      writes: store.writes - w0,
      txs: store.transactions - t0,
      firstMs: res.telemetry.firstTextMs ?? res.telemetry.totalMs,
      totalMs: res.telemetry.totalMs,
    });
    turn++;
  }

  assert.deepEqual(order, { item: 'cardamom bun', day: 'friday' });
  assert.deepEqual(domainToolsCalled, ['special', 'invoice']);

  // Verify 100% prompt-cache prefix invariance across all concierge calls (turns 0..3 + turn 4 hop 0)!
  const conciergeCalls = offeredToolsPerCall.slice(0, -2);
  const conciergeSystems = stableSystemPerCall.slice(0, -2);
  assert.ok(conciergeCalls.every((t) => t === conciergeCalls[0]), 'Tool prefix MUST be byte-identical across turns!');
  assert.ok(conciergeSystems.every((s) => s === conciergeSystems[0]), 'Stable system[0] MUST be byte-identical across turns!');

  return rows;
}

const allRuns: Awaited<ReturnType<typeof runSpikeOnce>>[] = [];
await runSpikeOnce(); // warmup
for (let i = 0; i < pairs; i++) {
  allRuns.push(await runSpikeOnce());
}

function p50(nums: number[]): string {
  const s = [...nums].sort((a, b) => a - b);
  return s[Math.ceil(0.5 * s.length) - 1]!.toFixed(2);
}

console.log(`Spike Conversational Harness vNext (MODEL_MS=${delay}, runs=${pairs}):`);
for (let i = 0; i < inputs.length; i++) {
  const sample = allRuns.map((r) => r[i]!);
  const row = sample[0]!;
  console.log(
    `  Turn ${row.turn}: calls=${row.calls}, reads=${row.reads}, writes=${row.writes}, tx=${row.txs}, first=${p50(sample.map((s) => s.firstMs))}ms, total=${p50(sample.map((s) => s.totalMs))}ms`,
  );
}
const totalCalls = allRuns[0]!.reduce((s, r) => s + r.calls, 0);
const totalOps = allRuns[0]!.reduce((s, r) => s + r.reads + r.writes, 0);
const totalTxs = allRuns[0]!.reduce((s, r) => s + r.txs, 0);
const totalMs = p50(allRuns.map((r) => r.reduce((s, x) => s + x.totalMs, 0)));
console.log(`  TOTAL: calls=${totalCalls}, storageOps=${totalOps} (tx=${totalTxs}), totalMs=${totalMs}ms`);
console.log('  PROMPT CACHE INVARIANCE: 100% byte-identical [tools, stableSystem[0]] verified!');
