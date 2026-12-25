import { expect, it } from 'bun:test';
import { defineAgent } from '../../src/types/agentConfig.js';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { mockV3ReplyModel } from '../helpers/mockLanguageModelV3Results.js';

const model = mockV3ReplyModel('desk');
const billing = defineAgent({ id: 'billing', instructions: 'Answer', model: mockV3ReplyModel('invoice') });

it('a dispatcher with one distinct destination spends only the specialist call', async () => {
  const desk = defineAgent({ id: 'desk', model, agents: [billing], handoffs: [billing.id] });
  const runtime = createRuntime({ agents: [desk, billing], defaultAgentId: desk.id });
  const trace = await runtime.runOnce({ input: 'invoice' });
  expect(trace.answer).toBe('invoice');
  expect(trace.spans.filter((span) => span.kind === 'llm')).toHaveLength(1);
});
