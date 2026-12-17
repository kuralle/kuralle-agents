import { expect, it } from 'bun:test';
import { defineAgent, defineFlow, reply } from '../../src/authoring/index.js';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { mockV3ReplyModel } from '../helpers/mockLanguageModelV3Results.js';

const model = mockV3ReplyModel('desk');
const billing = defineAgent({ id: 'billing', instructions: 'Answer', model: mockV3ReplyModel('invoice') });
const start = reply({ id: 'menu', instructions: '', response: () => 'menu', next: () => ({ end: 'ok' }) });
const menu = defineFlow({ name: 'menu', description: 'Menu', binding: true, start, nodes: [start] });

it('a dispatcher with one distinct destination spends only the specialist call', async () => {
  const desk = defineAgent({ id: 'desk', model, agents: [billing], handoffs: [billing.id] });
  const runtime = createRuntime({ agents: [desk, billing], defaultAgentId: desk.id });
  const trace = await runtime.runOnce({ input: 'invoice' });
  expect(trace.answer).toBe('invoice');
  expect(trace.spans.filter(span => span.kind === 'llm')).toHaveLength(1);
});

it('uses a validated binding transfer once and rejects an undeclared destination', async () => {
  const desk = defineAgent({ id: 'desk', model, instructions: 'Answer', agents: [billing], flows: [menu] });
  let calls = 0;
  const runtime = createRuntime({
    agents: [desk, billing], defaultAgentId: desk.id,
    hostClassify: async () => ({ action: 'transfer', targetAgentId: ++calls === 1 ? 'billing' : 'other' }),
  });
  expect((await runtime.run({ sessionId: 'valid', input: 'invoice' })).text).toBe('invoice');
  expect((await runtime.run({ sessionId: 'invalid', input: 'invoice' })).text).toBe('desk');
  expect(calls).toBe(2);
});
