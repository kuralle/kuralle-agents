import { expect, it } from 'bun:test';
import { z } from 'zod';
import { createRuntime, type HarnessConfig } from '../../src/runtime/Runtime.js';
import { handoffFilters } from '../../src/runtime/handoffFilters.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { defineTool } from '../../src/tools/effect/defineTool.js';
import { defineAgent } from '../../src/types/agentConfig.js';
import { scriptedStreamModel, type ScriptedStep } from '../helpers/scriptedStreamModel.js';

const SESSION = 'handoff-tool-results';
const REFUND = { name: 'refund', input: {} };
const transfer = (targetAgentId: string) => ({
  name: 'transfer_to_agent',
  input: { targetAgentId, reason: 'needs a specialist' },
});

function start(steps: ScriptedStep[], config: Partial<HarnessConfig> = {}) {
  const { model, calls } = scriptedStreamModel(steps);
  const refund = defineTool({
    name: 'refund',
    description: 'Refund the order',
    input: z.object({}),
    execute: async () => ({ refunded: 42 }),
  });
  const agent = { instructions: 'Help.', model, tools: { refund } };
  const runtime = createRuntime({
    agents: [
      defineAgent({ id: 'first', ...agent, handoffs: ['second', 'human'] }),
      defineAgent({ id: 'second', ...agent }),
    ],
    defaultAgentId: 'first',
    sessionStore: new MemoryStore(),
    ...config,
  });
  const run = (input: string) => runtime.run({ sessionId: SESSION, input });
  const messages = async () => (await runtime.getRunStore(SESSION).getRunState(SESSION))!.messages;
  return { runtime, run, calls, messages };
}

it.each([
  ['in an earlier step', [{ tools: [REFUND] }, { tools: [transfer('second')] }]],
  ['beside the transfer', [{ text: 'Never sent.', tools: [REFUND, transfer('second')] }]],
] as Array<[string, ScriptedStep[]]>)('shows the next agent a refund made %s', async (_when, steps) => {
  const { run, calls } = start([...steps, { text: 'You were refunded.' }]);
  await run('Refund me');
  expect(calls.at(-1)?.prompt).toContain('"refunded":42');
  expect(calls.at(-1)?.prompt).not.toContain('Never sent.');
});

it('leaves out the text the user never read and a step that only transferred', async () => {
  const { run, calls, messages } = start([
    { text: 'I will transfer you.', tools: [transfer('second')] },
    { text: 'Hello.' },
  ]);
  await run('Hi');
  expect(calls[1]?.prompt).not.toContain('I will transfer you.');
  expect(await messages()).toEqual([
    { role: 'user', content: 'Hi' },
    { role: 'assistant', content: 'Hello.' },
  ]);
});

it('keeps the refund for the time after a person took over', async () => {
  const { run, messages } = start([{ tools: [REFUND] }, { tools: [transfer('human')] }]);
  await run('Refund me');
  expect(JSON.stringify(await messages())).toContain('"refunded":42');
});

it('lets a handoff filter remove it', async () => {
  const { run, calls } = start(
    [{ tools: [REFUND] }, { tools: [transfer('second')] }, { text: 'Hello.' }],
    { handoffInputFilter: handoffFilters.removeToolHistory },
  );
  await run('Refund me');
  expect(calls.at(-1)?.prompt).not.toContain('refunded');
});
