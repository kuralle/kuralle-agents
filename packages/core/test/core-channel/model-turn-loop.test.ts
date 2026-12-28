import { expect, it } from 'bun:test';
import { MockLanguageModelV3 } from 'ai/test';
import { z } from 'zod';
import { ConversationLoop, TextDriver, createRuntime, defineAgent, defineTool, type ModelStep } from '../../src/index.js';
import { mockV3StreamTextModel } from '../helpers/mockLanguageModelV3Results.js';
import { scriptedStreamModel } from '../helpers/scriptedStreamModel.js';

const call = { toolName: 'lookup', toolCallId: 'first', input: {} };
const lookup = { finishReason: 'tool-calls' as const, messages: [], calls: [call] };
const stop = { finishReason: 'stop' as const, messages: [], calls: [] };

function desk(infer: ModelStep, execute: () => Promise<string>, maxToolCalls = 2) {
  const agent = defineAgent({
    id: 'desk', model: mockV3StreamTextModel('unused'), limits: { maxToolCalls },
    globalTools: { lookup: defineTool({ name: 'lookup', description: 'Read a code', input: z.object({}), execute }) },
  });
  return createRuntime({
    agents: [agent], defaultAgentId: agent.id,
    driver: new TextDriver({ modelLoop: new ConversationLoop(infer) }),
  });
}

it('passes a journaled tool result to the next provider step', async () => {
  let steps = 0;
  const runtime = desk(async ({ messages }, emit) => {
    if (++steps === 1) return lookup;
    expect(JSON.stringify(messages.at(-1))).toContain('BLUE');
    emit('Found');
    return stop;
  }, async () => 'BLUE');
  expect((await runtime.run({ input: 'code' })).text).toBe('Found');
  expect(steps).toBe(2);
});

it('rejects the entire batch before executing a single effect over budget', async () => {
  let calls = 0;
  const runtime = desk(async () => ({
    ...lookup, calls: [call, { ...call, toolCallId: 'second' }],
  }), async () => String(++calls), 1);
  const handle = runtime.run({ input: 'code' });
  const reasons = [];
  for await (const part of handle.events) if (part.type === 'turn-incomplete') reasons.push(part.payload.reason);
  await handle;
  expect(reasons).toEqual(['tool-budget']);
  expect(calls).toBe(0);
});

it('tells the model about a tool it cannot use, and runs nothing from that answer', async () => {
  let calls = 0;
  let steps = 0;
  let answers: unknown[] = [];
  const runtime = desk(async ({ messages }, emit) => {
    answers = messages.flatMap(({ role, content }) => (role === 'tool' ? content : []));
    if (++steps === 1) return { ...lookup, calls: [call, { ...call, toolName: 'hidden', toolCallId: 'second' }] };
    emit('Sorry, I cannot do that.');
    return stop;
  }, async () => String(++calls));
  const { text } = await runtime.run({ input: 'code' });
  expect(text).toBe('Sorry, I cannot do that.');
  expect(calls).toBe(0);
  expect(answers).toMatchObject([
    { toolCallId: 'first', output: { value: { error: true, message: expect.stringContaining('was not run') } } },
    { toolCallId: 'second', output: { value: { error: true, message: expect.stringContaining('Available tools: lookup') } } },
  ]);
});

it('ends the turn when the model keeps calling a tool that does not exist', async () => {
  let steps = 0;
  const runtime = desk(async ({ tools }, emit) => {
    steps += 1;
    if (tools) return { ...lookup, calls: [{ ...call, toolName: 'hidden', toolCallId: `call-${steps}` }] };
    emit('I cannot look that up.');
    return stop;
  }, async () => 'BLUE');
  expect((await runtime.run({ input: 'code' })).text).toBe('I cannot look that up.');
});

it.each([
  ['a tool that does not exist', 'hidden', {}],
  ['arguments that the tool rejects', 'lookup', { code: 5 }],
])('answers a call once after %s', async (_case, name, input) => {
  const results: number[] = [];
  const { model: script } = scriptedStreamModel([{ tools: [{ name, input }] }, { text: 'Which code?' }]);
  const model = new MockLanguageModelV3({
    doStream: async (request) => {
      results.push(request.prompt.flatMap(({ role, content }) => (role === 'tool' ? content : [])).length);
      return script.doStream(request);
    },
  });
  const agent = defineAgent({
    id: 'desk', model,
    globalTools: { lookup: defineTool({ name: 'lookup', description: 'Read a code', input: z.object({ code: z.string() }), execute: async () => 'BLUE' }) },
  });
  const { text } = await createRuntime({ agents: [agent], defaultAgentId: agent.id }).run({ input: 'code' });
  expect(text).toBe('Which code?');
  expect(results).toEqual([0, 1]);
});

it('drops late text and effects from a provider that ignores cancellation', async () => {
  const control = new AbortController();
  let calls = 0;
  const runtime = desk(async (_, emit) => {
    control.abort(new Error('superseded'));
    emit('late');
    return lookup;
  }, async () => String(++calls));
  const handle = runtime.run({ input: 'code', abortSignal: control.signal });
  const output = [];
  for await (const part of handle.events) if (part.type === 'text-delta') output.push(part.payload.delta);
  await Promise.resolve(handle).catch(() => {});
  expect(output).toEqual([]);
  expect(calls).toBe(0);
});
