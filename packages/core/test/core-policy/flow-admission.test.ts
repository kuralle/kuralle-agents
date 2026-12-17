import { expect, it } from 'bun:test';
import { z } from 'zod';
import { action, collect, defineAgent, defineFlow, reply } from '../../src/authoring/index.js';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { stubModel } from '../core-durable/helpers.js';

const blocked = { id: 'admission', process: () => ({ action: 'block' as const, message: 'Rejected' }) };

it('blocks direct actions and routing before any agent work or durable input write', async () => {
  let work = 0;
  const start = action({ id: 'charge', run: async () => { work++; return { end: 'ok' }; } });
  const flow = defineFlow({ name: 'pay', binding: true, description: 'Pay', start, nodes: [start] });
  const store = new MemoryStore();
  const runtime = createRuntime({
    agents: [defineAgent({ id: 'desk', model: stubModel, flows: [flow], guardrails: { input: [blocked] } })],
    defaultAgentId: 'desk', sessionStore: store,
    hostClassify: async () => { work++; return { action: 'enterFlow', flowName: 'pay' }; },
  });
  for (const direct of [true, false]) {
    const sessionId = String(direct);
    const handle = runtime.run({
      sessionId, input: 'private input',
      ...(direct ? { kind: 'flow' as const, flowName: 'pay' } : {}),
    });
    const events = [];
    for await (const part of handle.events) events.push(part.type);
    expect((await handle).text).toBe('Rejected');
    expect(events).toContain('safety-blocked');
    expect(events).not.toContain('model-call-start');
    expect(JSON.stringify(await store.get(sessionId))).not.toContain('private input');
  }
  expect(work).toBe(0);
});

it('screens fresh pending input once on each turn and preserves a blocked collection', async () => {
  const seen: string[] = [];
  const end = reply({ id: 'end', instructions: '', response: () => 'Accepted', next: () => ({ end: 'ok' }) });
  const start = collect({
    id: 'day', schema: z.object({ day: z.literal('friday') }),
    resolvers: [{ field: 'day', kind: 'enum_check', values: ['friday'] }],
    onComplete: () => end,
  });
  const flow = defineFlow({ name: 'order', description: 'Order', start, nodes: [start, end] });
  const runtime = createRuntime({
    agents: [defineAgent({
      id: 'desk', model: stubModel, flows: [flow],
      guardrails: { input: [{ id: 'gate', process: ({ input }) => {
        seen.push(input);
        return input === 'bad' ? { action: 'block', message: 'Rejected' } : { action: 'modify', input: 'friday' };
      } }] },
    })],
    defaultAgentId: 'desk',
  });
  const first = await runtime.run({ kind: 'flow', flowName: 'order', sessionId: 's', input: 'bad' });
  expect(first.text).toBe('Rejected');
  const next = await runtime.run({ sessionId: 's', runId: first.runId, input: 'alias' });
  expect(next.text).toBe('Accepted');
  expect(seen).toEqual(['bad', 'alias']);
});

it('screens a transfer with the receiving agent before its model runs', async () => {
  const target = defineAgent({ id: 'target', instructions: 'help', model: stubModel, guardrails: { input: [blocked] } });
  const runtime = createRuntime({
    agents: [defineAgent({ id: 'desk', model: stubModel, agents: [target] }), target],
    defaultAgentId: 'desk',
    hostClassify: async () => ({ action: 'transfer', targetAgentId: target.id }),
  });
  expect((await runtime.run({ input: 'staff only' })).text).toBe('Rejected');
});

it('omits rejected input from both exported and stored traces', async () => {
  const agent = defineAgent({ id: 'desk', model: stubModel, guardrails: { input: [blocked] } });
  const runtime = createRuntime({ agents: [agent], defaultAgentId: agent.id });
  const trace = await runtime.runOnce({ sessionId: 'private', input: 'secret value' });
  expect(trace.answer).toBe('Rejected');
  expect(JSON.stringify([trace, await runtime.listTraces('private')])).not.toContain('secret value');
});

it('rejects a disconnected request before creating a session', async () => {
  const agent = defineAgent({ id: 'desk', model: stubModel });
  const runtime = createRuntime({ agents: [agent], defaultAgentId: agent.id });
  const handle = runtime.run({ sessionId: 'gone', input: 'hello', abortSignal: AbortSignal.abort(new Error('gone')) });
  await expect(handle.runId).rejects.toThrow('gone');
  await expect(Promise.resolve(handle)).rejects.toThrow('gone');
  expect(await runtime.getSession('gone')).toBeNull();
});
