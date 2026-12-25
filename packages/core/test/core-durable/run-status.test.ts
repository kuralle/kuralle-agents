import { expect, it } from 'bun:test';
import { defineAgent } from '../../src/types/agentConfig.js';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import type { ChannelDriver } from '../../src/types/channel.js';
import { stubModel } from './helpers.js';

function setup() {
  const during: string[] = [];
  const runtime = createRuntime({
    agents: [defineAgent({ id: 'a', instructions: 'Help.', model: stubModel })],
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
      during.push(...(await statuses('running')));
      return { text: 'Hello.', toolResults: [] };
    },
    awaitUser: async () => ({ type: 'message', input: '' }),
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
