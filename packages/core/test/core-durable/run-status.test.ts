import { expect, it } from 'bun:test';
import { z } from 'zod';
import { defineAgent } from '../../src/authoring/defineAgent.js';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { collect, defineFlow, reply } from '../../src/types/flow.js';
import type { ChannelDriver } from '../../src/types/channel.js';
import { consumePendingUserInput } from '../../src/runtime/channels/inputBuffer.js';
import { stubModel } from './helpers.js';

const done = reply({ id: 'done', instructions: '', response: () => 'Booked.', next: () => ({ end: 'done' }) });
const name = collect({
  id: 'name', schema: z.object({ name: z.string() }),
  resolvers: [{ field: 'name', kind: 'enum_check', values: ['Ann'] }],
  onComplete: () => done,
});
const book = defineFlow({ name: 'book', description: 'book', start: name, nodes: [name, done] });

function setup() {
  const during: string[] = [];
  const runtime = createRuntime({
    agents: [defineAgent({ id: 'a', instructions: 'Help.', model: stubModel, flows: [book] })],
    defaultAgentId: 'a',
    sessionStore: new MemoryStore(),
  });
  const statuses = async (status: 'running' | 'idle' | 'finished') => {
    const ids: string[] = [];
    for await (const ref of runtime.getRunStore().listRuns({ status })) ids.push(ref.runId);
    return ids;
  };
  const driver: ChannelDriver = {
    async runAgentTurn() {
      during.push(...await statuses('running'));
      return { text: 'Hello.', toolResults: [] };
    },
    awaitUser: async (ctx) => ({ type: 'message', input: consumePendingUserInput(ctx.session, ctx.runState) }),
  };
  return { runtime, statuses, driver, during };
}

it('reports a conversation as running during a turn and idle between turns', async () => {
  const { runtime, statuses, driver, during } = setup();
  for (let turn = 1; turn <= 2; turn++) {
    await runtime.run({ sessionId: 's', input: 'hi', driver });
    expect(during).toEqual(Array(turn).fill('s'));
    expect(await statuses('running')).toEqual([]);
    expect(await statuses('idle')).toEqual(['s']);
  }
});

it('reports a flow run as idle while it waits and finished when the flow ends', async () => {
  const { runtime, statuses, driver } = setup();
  const first = await runtime.run({ sessionId: 's', kind: 'flow', flowName: 'book', input: 'hi', driver });
  expect(await statuses('idle')).toEqual([first.runId!]);
  await runtime.run({ sessionId: 's', runId: first.runId, input: 'Ann', driver });
  expect(await statuses('finished')).toEqual([first.runId!]);
  expect(await statuses('running')).toEqual([]);
});
