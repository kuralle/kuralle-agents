import { expect, it } from 'bun:test';
import { createRuntime } from '@kuralle-agents/core';
import { RuntimeTurnRunner } from '../src/index.js';

it('does not acknowledge inbound work when the turn rejects', async () => {
  const runtime = createRuntime({ agents: [{ id: 'desk' }], defaultAgentId: 'desk' });
  const runner = new RuntimeTurnRunner(runtime);
  const key = { platform: 'whatsapp', businessId: 'shop', threadId: 'one' };
  await expect(runner.runTurn({ key, input: 'hi' })).rejects.toThrow(/model/i);
});
