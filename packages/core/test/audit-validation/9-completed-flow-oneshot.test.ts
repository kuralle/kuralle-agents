import { expect, it } from 'bun:test';
import { defineAgent } from '../../src/authoring/defineAgent.js';
import { action, defineFlow, reply } from '../../src/types/flow.js';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { stubModel } from '../core-durable/helpers.js';

it('accepts a new order after failure or completion and ignores duplicate deliveries', async () => {
  let attempts = 0;
  const receipt = reply({
    id: 'receipt', instructions: '', response: () => 'Placed', next: () => ({ end: 'ok' }),
  });
  const place = action({
    id: 'place',
    run: async () => {
      if (++attempts === 1) throw new Error('temporary outage');
      return receipt;
    },
  });
  const flow = defineFlow({
    name: 'order', description: 'Order', binding: true, start: place, nodes: [place, receipt],
  });
  const runtime = createRuntime({
    agents: [defineAgent({ id: 'desk', flows: [flow], model: stubModel })],
    defaultAgentId: 'desk',
    hostClassify: async () => ({ action: 'enterFlow', flowName: 'order' }),
  });
  const order = (idempotencyKey: string) =>
    runtime.run({ sessionId: 's', input: 'One bun', idempotencyKey });
  expect((await order('1')).text).not.toBe('Placed');
  expect((await order('2')).text).toBe('Placed');
  const retry = order('2');
  const events = [];
  for await (const part of retry.events) events.push(part.type);
  expect(events).toEqual(['done']);
  expect((await retry).text).toBe('Placed');
  await expect(runtime.run({ sessionId: 's', input: 'Two buns', idempotencyKey: '2' }))
    .rejects.toThrow('Input ID already used');
  expect((await order('3')).text).toBe('Placed');
  expect(attempts).toBe(3);
});
