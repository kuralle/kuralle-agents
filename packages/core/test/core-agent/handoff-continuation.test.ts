import { expect, it } from 'bun:test';
import { defineAgent } from '../../src/authoring/defineAgent.js';
import { AgentPrompt } from '../../src/prompts/AgentPrompt.js';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { mockV3StreamTextModel } from '../helpers/mockLanguageModelV3Results.js';

it('renders a nested async persona once on a silent handoff and retains the continuation', async () => {
  const model = mockV3StreamTextModel('Done.');
  let renders = 0;
  const target = defineAgent({
    id: 'target', model, instructions: async () => {
      renders++;
      return new AgentPrompt().role('Invoice specialist');
    },
  });
  const runtime = createRuntime({
    agents: [defineAgent({ id: 'desk', model, agents: [target] }), target],
    defaultAgentId: 'desk',
  });
  expect((await runtime.run({ input: 'Invoice?' })).text).toBe('Done.');
  const prompt = JSON.stringify(model.doStreamCalls[0]?.prompt);
  expect(prompt.match(/Invoice specialist/g)).toHaveLength(1);
  expect(prompt).toContain('Handoff continuation');
  expect(renders).toBe(1);
});
