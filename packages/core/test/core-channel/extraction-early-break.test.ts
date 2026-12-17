import { expect, it } from 'bun:test';
import { z } from 'zod';
import { collect, defineAgent, defineFlow, reply } from '../../src/authoring/index.js';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { mockV3MultiStepStreamModel, mockV3ToolCallStreamResult } from '../helpers/mockLanguageModelV3Results.js';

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
