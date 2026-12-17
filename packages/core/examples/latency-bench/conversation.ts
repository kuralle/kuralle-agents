/**
 * Offline call accounting for the five inputs from jev-router-multiturn.
 * Script the provider, not the runtime. Timings are synthetic, not a model comparison.
 */
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { z } from 'zod';
import { defineAgent } from '../../src/authoring/defineAgent.js';
import { collect, defineFlow, reply } from '../../src/authoring/nodes.js';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { newSessionId } from '../../src/runtime/openRun.js';
import { classifyHostTarget } from '../../src/runtime/select.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { defineTool } from '../../src/tools/effect/defineTool.js';
import { resolveDeterministicSlots } from '../../src/flow/slotResolution.js';

// Disable even zero-millisecond inter-chunk timers so MODEL_MS=0 can exercise
// the framework without sleeping between parts.
const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
const stop = { unified: 'stop' as const, raw: undefined };
const toolCalls = { unified: 'tool-calls' as const, raw: undefined };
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
const days = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const ask = 'Which item and day?';
const special = 'The special is a cardamom bun for $3.50.';
const expected = [
  ask,
  special,
  'Which day?',
  'One cardamom bun for friday.',
  'Your last invoice was $18.50.',
];
const delay = Number(process.env.MODEL_MS ?? 25);
const storeDelay = Number(process.env.STORE_MS ?? 0);
const pairs = Number(process.env.PAIRS ?? 20);
assert.ok(Number.isSafeInteger(pairs) && pairs > 0);
assert.ok([delay, storeDelay].every((n) => Number.isFinite(n) && n >= 0));
const variants = ['baseline', 'template', 'resolver+template'] as const;
type Variant = (typeof variants)[number];

async function replay(variant: Variant, probe = false) {
  const rows = [];
  let turn = 0;
  let calls: string[] = [];
  let host = 0;
  let reads = 0;
  let writes = 0;
  let order: unknown;
  const tools: string[] = [];
  class Store extends MemoryStore {
    override async get(id: string) {
      reads++;
      if (storeDelay) await sleep(storeDelay);
      return super.get(id);
    }
    override async save(session: Parameters<MemoryStore['save']>[0]) {
      writes++;
      if (storeDelay) await sleep(storeDelay);
      return super.save(session);
    }
  }
  const store = new Store();
  const model = new MockLanguageModelV3({
    doGenerate: async ({ prompt }) => {
      assert.match(JSON.stringify(prompt), /internal routing classifier/);
      calls.push('classify');
      if (delay) await sleep(delay);
      const text = JSON.stringify({
        action: turn === 0 ? 'enterFlow' : turn === 4 ? 'transfer' : 'keep',
        flowName: turn === 0 ? 'order' : null,
        agentId: turn === 4 ? 'billing' : null,
        reason: null,
        confidence: 1,
      });
      return { content: [{ type: 'text', text }], usage, finishReason: stop, warnings: [] };
    },
    doStream: async ({ tools: offered, prompt }) => {
      if (delay) await sleep(delay);
      const has = (name: string) => offered?.some((tool) => tool.name === name);
      const tool = (name: string, args = {}) => {
        assert.ok(has(name), name);
        calls.push(name);
        return stream([
          {
            type: 'tool-call' as const,
            toolCallId: crypto.randomUUID(),
            toolName: name,
            input: JSON.stringify(args),
          },
          { type: 'finish' as const, finishReason: toolCalls, usage },
        ]);
      };
      const text = (purpose: string, value: string) => {
        calls.push(purpose);
        return stream([
          { type: 'text-start' as const, id: 't' },
          { type: 'text-delta' as const, id: 't', delta: value },
          { type: 'text-end' as const, id: 't' },
          { type: 'finish' as const, finishReason: stop, usage },
        ]);
      };
      if (has('submit_collect_order_data')) {
        if (turn === 2 && prompt.at(-1)?.role !== 'tool') {
          return tool('submit_collect_order_data', { item: 'cardamom bun', day: null });
        }
        if (turn === 3) return tool('submit_collect_order_data', { day: 'friday' });
        return text('silent', 'Which day?');
      }
      if (turn === 1)
        return prompt.at(-1)?.role === 'tool' ? text('answer', special) : tool('todays_special');
      if (turn === 3) return text('summary', expected[3]!);
      if (has('transfer_to_agent'))
        return tool('transfer_to_agent', { targetAgentId: 'billing', reason: 'invoice' });
      return prompt.at(-1)?.role === 'tool' ? text('answer', expected[4]!) : tool('last_invoice');
    },
  });
  const billing = defineAgent({
    id: 'billing',
    instructions: 'Look up the invoice.',
    model,
    globalTools: {
      last_invoice: defineTool({
        name: 'last_invoice',
        description: 'Get invoice',
        input: z.object({}),
        execute: async () => {
          tools.push('invoice');
          return { invoiceUsd: 18.5 };
        },
      }),
    },
  });
  const done = reply({
    id: 'done',
    instructions: 'Summarize the order.',
    response: variant === 'baseline' ? undefined : (state) => `One ${state.item} for ${state.day}.`,
    next: () => ({ end: 'ordered' }),
  });
  const intake = collect({
    id: 'collect_order',
    schema: z.object({ item: z.string().min(2).nullable(), day: z.string().min(2).nullable() }),
    required: ['item', 'day'],
    resolvers:
      variant === 'resolver+template' ? [{ kind: 'enum_check', field: 'day', values: days }] : undefined,
    ask: (missing) => (missing.length === 2 ? ask : `Which ${missing[0]}?`),
    onComplete: (data, state) => {
      order = data;
      Object.assign(state, data);
      return done;
    },
  });
  // Report a counterexample alongside the happy path. The enum resolver
  // sees tokens and prefixes, so never treat this speed test as proof of intent.
  if (probe && intake.resolvers) {
    const { resolved } = resolveDeterministicSlots(intake, {
      userText: 'not friday',
      state: {},
      missing: ['day'],
    });
    console.log('Negation probe, expected no day for "not friday". Resolved', resolved);
  }
  const concierge = defineAgent({
    id: 'concierge',
    instructions: 'Use the order flow for orders.',
    model,
    flows: [
      defineFlow({
        name: 'order',
        description: 'Take an order',
        binding: true,
        start: intake,
        nodes: [intake, done],
      }),
    ],
    globalTools: {
      todays_special: defineTool({
        name: 'todays_special',
        description: 'Get special',
        input: z.object({}),
        execute: async () => {
          tools.push('special');
          return { special: 'Cardamom bun', priceUsd: 3.5 };
        },
      }),
    },
    agents: [billing],
    handoffs: ['billing'],
    experimental: { outOfBandControl: true },
  });
  const runtime = createRuntime({
    agents: [concierge, billing],
    defaultAgentId: 'concierge',
    defaultModel: model,
    sessionStore: store,
    hostClassify: (options) => {
      host++;
      return classifyHostTarget(options);
    },
  });
  const sessionId = newSessionId();
  for (const input of inputs) {
    calls = [];
    reads = writes = host = 0;
    const messages: string[] = [];
    let spoken = '';
    let starts = 0;
    let controls = 0;
    let first: number | undefined;
    const start = performance.now();
    const handle = runtime.run({ sessionId, input });
    for await (const part of handle.events) {
      if (part.type === 'model-call-start') {
        starts++;
        if (part.payload.controlPath) controls++;
      }
      if (part.type === 'text-end') {
        messages.push(spoken);
        spoken = '';
      }
      if (part.type === 'error') throw new Error(JSON.stringify(part.payload));
      if (part.type === 'text-delta' && part.payload.delta) {
        first ??= performance.now() - start;
        spoken += part.payload.delta;
      }
    }
    await handle;
    const ms = performance.now() - start;
    if (process.env.TRACE) console.log({ variant, turn, calls, host, reads, writes, messages, ms });
    assert.equal(starts, calls.length);
    assert.equal(controls, calls.filter((c) => c === 'classify').length);
    assert.deepEqual(messages, turn === 1 ? [special, ask] : [expected[turn]]);
    assert.ok(first !== undefined);
    rows.push({ calls, host, reads, writes, first, ms });
    turn++;
  }
  assert.deepEqual(order, { item: 'cardamom bun', day: 'friday' });
  assert.deepEqual(tools, ['special', 'invoice']);
  assert.equal((await store.get(sessionId))?.activeAgentId, 'billing');
  return rows;
}

for (const v of variants) await replay(v, true);
const samples = new Map<Variant, Awaited<ReturnType<typeof replay>>[]>();
for (let i = 0; i < pairs; i++) {
  for (const v of [...variants.slice(i % variants.length), ...variants.slice(0, i % variants.length)]) {
    const runs = samples.get(v) ?? [];
    runs.push(await replay(v));
    samples.set(v, runs);
  }
}
function stats(values: number[]) {
  values.sort((a, b) => a - b);
  return [0.5, 0.95].map((q) => values[Math.ceil(q * values.length) - 1]!.toFixed(2)).join('/');
}
console.log({ delay, storeDelay, pairs });
for (const [variant, runs] of samples) {
  console.log(variant, 'p50/p95 in ms');
  for (const [i, row] of runs[0]!.entries()) {
    const data = runs.map((r) => r[i]!);
    assert.ok(
      data.every(
        (r) =>
          r.calls.join() === row.calls.join() &&
          r.host === row.host &&
          r.reads === row.reads &&
          r.writes === row.writes,
      ),
    );
    console.log(i + 1, row.calls.join(' → ') || 'local', {
      host: row.host,
      reads: row.reads,
      writes: row.writes,
      first: stats(data.map((d) => d.first)),
      ms: stats(data.map((d) => d.ms)),
    });
  }
  const totalCalls = runs[0]!.reduce((sum, row) => sum + row.calls.length, 0);
  const operations = runs[0]!.reduce((sum, row) => sum + row.reads + row.writes, 0);
  console.log(
    { totalCalls, operations },
    'total ms',
    stats(runs.map((r) => r.reduce((sum, row) => sum + row.ms, 0))),
  );
}
