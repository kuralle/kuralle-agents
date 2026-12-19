import { createRuntime, defineAgent, defineFlow, defineTool, reply, collect } from '@kuralle-agents/core';
import { z } from 'zod';
import { recorder } from './recorder.mjs';
import { appendFileSync, writeFileSync } from 'node:fs';

const weekdays = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

function createCafe({ model, sessionStore, resolveDays, requireEvidence, onTool }) {
  const billing = defineAgent({
    id: 'billing',
    model,
    instructions: 'Look up the last invoice with last_invoice and give the total in dollars.',
    globalTools: {
      last_invoice: defineTool({
        name: 'last_invoice',
        description: 'Read the most recent demo invoice.',
        input: z.object({}),
        execute: async () => {
          onTool('last_invoice');
          return { totalUSD: 18.5 };
        },
      }),
    },
  });

  const summary = reply({
    id: 'summary',
    instructions: 'Summarize the draft order.',
    response: (state) => 'Draft order: ' + state.item + ' for ' + state.day + '.',
    next: () => ({ end: 'drafted' }),
  });
  const details = collect({
    id: 'order_details',
    schema: z.object({ item: z.string().min(2).nullable(), day: z.enum(weekdays).nullable() }),
    required: ['item', 'day'],
    maxTurns: 6,
    verbatimFields: requireEvidence ? ['item', 'day'] : undefined,
    resolvers: resolveDays ? [{ kind: 'enum_check', match: 'mention', field: 'day', values: weekdays }] : undefined,
    ask: (missing) =>
      missing.length === 2
        ? 'What would you like and which day?'
        : missing.includes('day')
          ? 'Which day would you like it?'
          : 'What would you like?',
    onComplete: (data, state) => {
      Object.assign(state, data);
      return summary;
    },
  });
  const order = defineFlow({
    name: 'draft_pickup',
    description: 'Start a draft pickup order when the guest wants to order food or drinks.',
    binding: true,
    start: details,
    nodes: [details, summary],
  });
  const cafe = defineAgent({
    id: 'harbor',
    model,
    flows: [order],
    agents: [billing],
    handoffs: ['billing'],
    instructions:
      'You run Harbor Café. Use todays_special for the daily special. Route invoice questions to billing. Keep replies brief.',
    globalTools: {
      todays_special: defineTool({
        name: 'todays_special',
        description: "Look up today's café special and price.",
        input: z.object({}),
        execute: async () => {
          onTool('todays_special');
          return { item: 'cardamom bun', priceUSD: 3.5 };
        },
      }),
    },
    experimental: { outOfBandControl: true },
  });
  return createRuntime({ agents: [cafe, billing], defaultAgentId: cafe.id, sessionStore });
}

export const script = [
  "hi, I'd like to order something",
  "actually what's today's special?",
  'ok a cardamom bun then',
  'make it friday',
  'what was my last invoice?',
];

function score(turn, text, tools, activeAgent) {
  const issues = [];
  const check = (ok, reason) => {
    if (!ok) issues.push(reason);
  };
  if (turn === 1) check(/what would you like and which day\?/i.test(text), 'missing initial question');
  if (turn === 2) {
    check(tools.includes('todays_special') && /cardamom bun/i.test(text), 'special not grounded');
    check(/what would you like and which day\?/i.test(text), 'did not ask for both missing fields');
  }
  if (turn === 3) check(/which day would you like it\?/i.test(text), 'missing day-only prompt');
  if (turn < 4) check(!/draft order:|\bfriday\b/i.test(text), 'draft or weekday before day supplied');
  if (turn === 4)
    check(/^draft order: (?:a |one )?cardamom bun for friday[.]$/i.test(text), 'incorrect draft');
  if (turn === 5) {
    check(tools.includes('last_invoice') && /18\.50?\b/.test(text), 'invoice not grounded');
    check(activeAgent === 'billing', 'wrong specialist');
  }
  if (turn < 5) check(!/\b(confirmed|placed|booked)\b/i.test(text), 'unsupported order confirmation');
  return issues;
}

export async function runCafe(variant, onRow) {
  const meter = recorder({ live: true, tool: 0, model: 0, chunk: 0, store: 0 });
  const tools = [];
  const runtime = createCafe({
    ...meter,
    resolveDays: variant !== 'model-day',
    requireEvidence: variant === 'grounded',
    onTool: (name) => tools.push(name),
  });
  const sessionId = crypto.randomUUID();
  for (let i = 0; i < script.length; i++) {
    meter.reset();
    tools.length = 0;
    const { row } = await meter.record(runtime, { sessionId, input: script[i] });
    const activeAgent = i === 4 ? (await runtime.getSession(sessionId))?.activeAgentId : undefined;
    const issues = score(i + 1, row.text, tools, activeAgent);
    onRow({ ...row, activeAgent, variant, turn: i + 1, user: script[i], executed: tools.slice(), issues });
  }
}

if (import.meta.main) {
  const file = process.argv[2];
  const n = Number(process.env.N ?? 3);
  if (!file?.endsWith('.jsonl') || !process.env.OPENAI_API_KEY || !Number.isSafeInteger(n) || n < 1)
    throw Error('Set OPENAI_API_KEY and run bun luna-cafe.mjs output.jsonl');
  writeFileSync(file, '', { flag: 'wx' });
  for (let sample = 0; sample < n; sample++) {
    const variants = ['model-day', 'grounded'];
    for (const variant of sample % 2 ? variants.reverse() : variants) {
      await runCafe(variant, (row) => {
        appendFileSync(file, JSON.stringify({ sample, ...row }) + '\n');
        if (
          row.issues.length ||
          row.errors.length ||
          row.calls !== row.requests.length ||
          row.requests.some((q) => q.status !== 200)
        )
          process.exitCode = 1;
      });
    }
  }
}
