import { expect, it } from 'bun:test';
import { z } from 'zod';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { defineTool } from '../../src/tools/effect/defineTool.js';
import { defineAgent } from '../../src/types/agentConfig.js';
import { scriptedStreamModel } from '../helpers/scriptedStreamModel.js';

const OVERFLOW = { error: new Error('prompt is too long') };

function setup(host: Parameters<typeof scriptedStreamModel>[0], desk: Parameters<typeof scriptedStreamModel>[0]) {
  const models = { host: scriptedStreamModel(host), desk: scriptedStreamModel(desk) };
  const refund = defineTool({
    name: 'refund',
    description: 'Refund',
    input: z.object({}),
    execute: async () => ({ reference: 'R1' }),
  });
  const runtime = createRuntime({
    agents: [
      defineAgent({ id: 'host', instructions: 'Help.', model: models.host.model, handoffs: ['desk'], tools: { refund } }),
      defineAgent({ id: 'desk', instructions: 'Help.', description: 'Desk', model: models.desk.model }),
    ],
    defaultAgentId: 'host',
    compaction: { model: scriptedStreamModel([]).model },
  });
  return { runtime, ...models };
}

it('shows the next agent the earlier refund again when its first prompt was too long', async () => {
  const transfer = { name: 'transfer_to_agent', input: { targetAgentId: 'desk', reason: 'r' } };
  const { runtime, desk } = setup(
    [{ tools: [{ name: 'refund', input: {} }] }, { tools: [transfer] }],
    [OVERFLOW, { text: 'It is refunded.' }],
  );
  expect((await runtime.run({ sessionId: 's', input: 'Refund me.' })).text).toBe('It is refunded.');
  expect(desk.calls).toHaveLength(2);
  expect(desk.calls[1]!.prompt).toContain('R1');
});

it('keeps the last reply when a scheduled wake overflows', async () => {
  const { runtime, host } = setup([{ text: 'Your refund is R1.' }, OVERFLOW, { text: 'Did it arrive?' }], []);
  await runtime.run({ sessionId: 's', input: 'Refund me.' });
  await runtime.run({ sessionId: 's', wake: { reason: 'follow-up' } });
  expect(host.calls.at(-1)!.prompt).toContain('Your refund is R1.');
});
