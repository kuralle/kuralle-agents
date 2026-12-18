import { expect, it } from 'bun:test';
import { z } from 'zod';
import { collect, defineAgent, defineFlow, reply } from '../../src/authoring/index.js';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { mockV3MultiStepStreamModel, mockV3ToolCallStreamResult, mockV3StreamResult } from '../helpers/mockLanguageModelV3Results.js';

function profile(...responses: unknown[]) {
  let calls = 0;
  const model = mockV3MultiStepStreamModel(responses.map(response => () =>
    mockV3ToolCallStreamResult('submit_profile_data', String(++calls), JSON.stringify(response))));
  const end = reply({ id: 'end', instructions: '', response: () => 'Ready', next: () => ({ end: 'ok' }) });
  const start = collect({
    id: 'profile', schema: z.object({ first: z.string(), last: z.string() }),
    verbatimFields: ['last'], ask: missing => missing.join(', '), onComplete: () => end,
  });
  const flow = defineFlow({ name: 'profile', description: 'Name', start, nodes: [start, end] });
  const runtime = createRuntime({
    agents: [defineAgent({ id: 'desk', flows: [flow], model })], defaultAgentId: 'desk',
  });
  return { runtime, calls: () => calls };
}

it('asks for explicitly unknown fields without another request and resumes with saved fields', async () => {
  const { runtime, calls } = profile({ first: 'Ada', last: null }, { last: 'Lovelace' });
  const first = await runtime.run({ kind: 'flow', flowName: 'profile', sessionId: 's', input: 'Ada' });
  expect(first.text).toBe('last');
  expect(calls()).toBe(1);
  const next = await runtime.run({ sessionId: 's', runId: first.runId, input: 'Lovelace' });
  expect(next.text).toBe('Ready');
  expect(calls()).toBe(2);
});

for (const partial of [{ first: 'Ada' }, { first: 'Ada', last: 'invented' }]) {
  it('allows another submit for missing or rejected evidence ' + JSON.stringify(partial), async () => {
    const { runtime, calls } = profile(partial, { first: 'Ada', last: 'Lovelace' });
    const result = await runtime.run({ kind: 'flow', flowName: 'profile', input: 'Ada Lovelace' });
    expect(result.text).toBe('Ready');
    expect(calls()).toBe(2);
  });
}

it('clarifies a negated option and answers a follow-up alongside an accepted field', async () => {
  const model = mockV3MultiStepStreamModel([() => mockV3StreamResult('Contains wheat.')]);
  const end = reply({ id: 'end', instructions: '', response: () => 'Friday selected.', next: () => ({ end: 'ok' }) });
  const start = collect({
    id: 'order', schema: z.object({ day: z.literal('friday') }),
    resolvers: [{ kind: 'enum_check', field: 'day', values: ['friday'] }],
    ask: () => 'Which day?', onComplete: () => end,
  });
  const flow = defineFlow({ name: 'order', description: 'Order', start, nodes: [start, end] });
  const runtime = createRuntime({
    agents: [defineAgent({ id: 'desk', flows: [flow], model })], defaultAgentId: 'desk',
  });
  const first = await runtime.run({ sessionId: 's', kind: 'flow', flowName: 'order', input: 'not Friday' });
  expect(first.text).toBe('Which day?');
  const handle = runtime.run({ sessionId: 's', runId: first.runId, input: 'Friday, and is it gluten free?' });
  let transcript = '';
  for await (const part of handle.events) if (part.type === 'text-delta') transcript += part.payload.delta;
  await handle;
  expect(transcript).toBe('Contains wheat.Friday selected.');
});

it('asks once when every requested field is explicitly unknown', async () => {
  const { runtime, calls } = profile({ first: null, last: null });
  const result = await runtime.run({ kind: 'flow', flowName: 'profile', input: 'Hello' });
  expect(result.text).toBe('first, last');
  expect(calls()).toBe(1);
});
