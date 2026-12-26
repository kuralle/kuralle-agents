import { expect, it } from 'bun:test';
import { z } from 'zod';
import { createRuntime, defineAgent, defineProcedure, MemoryStore } from '../../src/index.js';
import { mockV3StreamResult } from '../helpers/mockLanguageModelV3Results.js';
import { MockLanguageModelV3 } from 'ai/test';
import { scriptedStreamModel } from '../helpers/scriptedStreamModel.js';

const instructions = 'Read the date and amount back to the customer before you record the promise.';

const promise = defineProcedure({
  id: 'promise',
  description: 'Record a promise to pay',
  stateSchema: z.object({ amount: z.number(), date: z.string() }),
  instructions,
  actions: {
    record: {
      description: 'Record the promise',
      requiresConfirmation: true,
      effect: 'non_idempotent_write',
      execute: async () => ({ ok: true }),
    },
  },
});

it('shows procedure instructions from the first model call, in a prefix that never changes', async () => {
  const scripted = scriptedStreamModel([
    { text: 'When can you pay?' },
    { tools: [{ name: 'promise__update', input: { amount: 4200, date: 'friday' } }] },
    { text: '4200 on Friday, correct?' },
    { tools: [{ name: 'promise__record', input: {} }] },
    { text: 'Recorded.' },
  ]);
  const stableSystems: string[] = [];
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      // The first system message is the cached prefix. Procedure state comes after the history.
      const head = options.prompt.find((message) => message.role === 'system');
      stableSystems.push(String(head?.content));
      return scripted.model.doStream(options) as Promise<ReturnType<typeof mockV3StreamResult>>;
    },
  });
  const runtime = createRuntime({
    agents: [defineAgent({ id: 'agent', instructions: 'Collect.', model, procedures: [promise] })],
    defaultAgentId: 'agent',
    sessionStore: new MemoryStore(),
  });

  await runtime.run({ sessionId: 's', input: 'hello' });
  expect(stableSystems[0]).toContain(instructions);
  expect(stableSystems[0]).toContain('especially before asking them to confirm');

  await runtime.run({ sessionId: 's', input: '4200 on Friday' });
  await runtime.run({ sessionId: 's', input: 'yes' });
  expect(stableSystems).toHaveLength(5);
  expect(new Set(stableSystems).size).toBe(1);
});
