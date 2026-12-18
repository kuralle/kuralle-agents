import { expect, it } from 'bun:test';
import { z } from 'zod';
import { ConversationLoop, TextDriver, createRuntime, defineAgent, defineTool, type ModelStep } from '../../src/index.js';
import { mockV3StreamTextModel } from '../helpers/mockLanguageModelV3Results.js';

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

it('does not run the first call of a batch that also names a hidden tool', async () => {
  let calls = 0;
  const runtime = desk(async () => ({
    ...lookup, calls: [call, { ...call, toolName: 'hidden', toolCallId: 'second' }],
  }), async () => String(++calls));
  const handle = runtime.run({ input: 'code' });
  await expect(Promise.resolve(handle)).rejects.toThrow('unavailable');
  expect(calls).toBe(0);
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
