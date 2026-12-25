import { expect, it } from 'bun:test';
import { defineAgent } from '../../src/types/agentConfig.js';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { mockV3StreamTextModel } from '../helpers/mockLanguageModelV3Results.js';

it('sends the opener to an answering agent exactly once', async () => {
  const model = mockV3StreamTextModel('Sure');
  const agent = defineAgent({ id: 'desk', instructions: 'Assist', model });
  const runtime = createRuntime({ agents: [agent], defaultAgentId: agent.id });
  const result = await runtime.run({ input: 'Do you deliver?' });
  expect(result.text).toBe('Sure');
  expect(JSON.stringify(model.doStreamCalls[0]?.prompt).match(/Do you deliver/g)).toHaveLength(1);
});

it('starts a proactive conversation without persisting a user message', async () => {
  const model = mockV3StreamTextModel('Welcome');
  const agent = defineAgent({ id: 'desk', instructions: 'Assist', model });
  const runtime = createRuntime({ agents: [agent], defaultAgentId: agent.id });
  const result = await runtime.run({ sessionId: 'new', wake: { reason: 'Welcome onboard' } });
  expect(result.text).toBe('Welcome');
  expect(JSON.stringify(model.doStreamCalls[0]?.prompt)).toContain('Welcome onboard');
  expect((await runtime.getSession('new'))?.messages.map((m) => m.role)).toEqual(['assistant']);
});
