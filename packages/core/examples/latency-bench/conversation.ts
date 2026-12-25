/**
 * Production Conversational Harness vNext benchmark on the 5-turn café conversation.
 * Zero DAG flows, zero regexes/wordlists, 100% prompt-cache prefix invariance.
 */
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { z } from 'zod';
import {
  createRuntime,
  defineAgent,
  defineProcedure,
  defineTool,
  MemoryStore,
} from '../../src/index.js';
import { newSessionId } from '../../src/runtime/openRun.js';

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
const delay = Number(process.env.MODEL_MS ?? 25);
const storeDelay = Number(process.env.STORE_MS ?? 0);
const pairs = Number(process.env.PAIRS ?? 10);

async function replay() {
  const rows = [];
  let turn = 0;
  let calls: string[] = [];
  let reads = 0;
  let writes = 0;
  let order: unknown;
  const tools: string[] = [];
  const conciergeToolPrefixes: string[] = [];
  const conciergeStableSystems: string[] = [];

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
    doStream: async ({ tools: offered, prompt }) => {
      if (delay) await sleep(delay);
      const names = (offered ?? []).map((t) => t.name).sort().join(',');
      if (names.includes('order__update')) {
        conciergeToolPrefixes.push(names);
        const firstSys = prompt.find((m) => m.role === 'system');
        conciergeStableSystems.push(firstSys ? String(firstSys.content) : '');
      }
      const lastRole = prompt.at(-1)?.role;
      const callTool = (name: string, args: Record<string, unknown> = {}) => {
        calls.push(name);
        return stream([
          {
            type: 'tool-call' as const,
            toolCallId: globalThis.crypto.randomUUID(),
            toolName: name,
            input: JSON.stringify(args),
          },
          { type: 'finish' as const, finishReason: toolCalls, usage },
        ]);
      };
      const say = (label: string, text: string) => {
        calls.push(label);
        return stream([
          { type: 'text-start' as const, id: 't' },
          { type: 'text-delta' as const, id: 't', delta: text },
          { type: 'text-end' as const, id: 't' },
          { type: 'finish' as const, finishReason: stop, usage },
        ]);
      };

      if (turn === 0) return say('ask', 'Sure! Which item and pickup day would you like?');
      if (turn === 1) {
        return lastRole === 'tool'
          ? say('answer', 'Today’s special is a cardamom bun for $3.50. Which item and day would you like?')
          : callTool('todays_special');
      }
      if (turn === 2) {
        return lastRole === 'tool'
          ? say('ask-day', 'One cardamom bun! Which day works for pickup?')
          : callTool('order__update', { item: 'cardamom bun' });
      }
      if (turn === 3) {
        return lastRole === 'tool'
          ? say('summary', 'One cardamom bun for Friday — all set!')
          : callTool('order__submit', { day: 'friday' });
      }
      if (names.includes('transfer_to_agent')) {
        return callTool('transfer_to_agent', { targetAgentId: 'billing', reason: 'invoice' });
      }
      return lastRole === 'tool'
        ? say('invoice', 'Your last invoice was $18.50.')
        : callTool('last_invoice');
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

  const orderProcedure = defineProcedure({
    id: 'order',
    description: 'Take a bakery pickup order',
    stateSchema: z.object({ item: z.string().min(2), day: z.string().min(2) }),
    instructions: 'Collect item and pickup day, then submit the order.',
    actions: {
      submit: {
        description: 'Submit the bakery pickup order',
        effect: 'idempotent_write',
        completesProcedure: true,
        execute: async ({ state }) => {
          order = state;
          return { orderId: 'ord_1', ...state };
        },
      },
    },
  });

  const concierge = defineAgent({
    id: 'concierge',
    instructions: 'You are a warm cafe concierge.',
    model,
    procedures: [orderProcedure],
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
  });

  const runtime = createRuntime({
    agents: [concierge, billing],
    defaultAgentId: 'concierge',
    defaultModel: model,
    sessionStore: store,
  });

  const sessionId = newSessionId();
  for (const input of inputs) {
    calls = [];
    reads = writes = 0;
    let first: number | undefined;
    const start = performance.now();
    const handle = runtime.run({ sessionId, input });
    for await (const part of handle.events) {
      if (part.type === 'error') throw new Error(JSON.stringify(part.payload));
      if (part.type === 'text-delta' && part.payload.delta) {
        first ??= performance.now() - start;
      }
    }
    await handle;
    rows.push({ calls, reads, writes, first: first ?? 0, ms: performance.now() - start });
    turn++;
  }

  assert.deepEqual(order, { item: 'cardamom bun', day: 'friday' });
  assert.deepEqual(tools, ['special', 'invoice']);
  assert.ok(conciergeToolPrefixes.every((p) => p === conciergeToolPrefixes[0]), 'Tool prefix must be 100% stable');
  assert.ok(conciergeStableSystems.every((s) => s === conciergeStableSystems[0]), 'Stable system[0] must be 100% stable');
  return rows;
}

await replay(); // warmup
const runs = [];
for (let i = 0; i < pairs; i++) runs.push(await replay());

function stats(values: number[]) {
  values.sort((a, b) => a - b);
  return [0.5, 0.95].map((q) => values[Math.ceil(q * values.length) - 1]!.toFixed(2)).join('/');
}
console.log({ delay, storeDelay, pairs, mode: 'harness-vnext-production' });
for (const [i, row] of runs[0]!.entries()) {
  const data = runs.map((r) => r[i]!);
  console.log(i + 1, row.calls.join(' -> '), {
    reads: row.reads,
    writes: row.writes,
    first: stats(data.map((d) => d.first)),
    ms: stats(data.map((d) => d.ms)),
  });
}
const totalCalls = runs[0]!.reduce((s, r) => s + r.calls.length, 0);
const operations = runs[0]!.reduce((s, r) => s + r.reads + r.writes, 0);
console.log({ totalCalls, operations }, 'total ms', stats(runs.map((r) => r.reduce((s, x) => s + x.ms, 0))));
