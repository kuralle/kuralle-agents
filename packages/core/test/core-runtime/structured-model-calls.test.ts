import { afterEach, beforeEach, expect, it } from 'bun:test';
import { z } from 'zod';
import { MockLanguageModelV3 } from 'ai/test';
import { createJudge } from '../../src/eval/simulation.js';
import { defineAgent } from '../../src/authoring/defineAgent.js';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { collect, defineFlow } from '../../src/types/flow.js';
import { mockV3GenerateResult, mockV3StreamResult } from '../helpers/mockLanguageModelV3Results.js';

const warnings: Array<{ type: string }> = [];
const sdk = globalThis as { AI_SDK_LOG_WARNINGS?: unknown };
beforeEach(() => {
  warnings.length = 0;
  sdk.AI_SDK_LOG_WARNINGS = (event: { warnings: typeof warnings }) => warnings.push(...event.warnings);
});
afterEach(() => { delete sdk.AI_SDK_LOG_WARNINGS; });

/** Like a hosted reasoning model: ignores temperature, and says so each time one is sent. */
function model(modelId: string, supportsTemperature: boolean, json = '{"scores":[],"summary":"ok"}') {
  const sent: Array<number | undefined> = [];
  const answer = (temperature?: number) => {
    sent.push(temperature);
    return temperature === undefined || supportsTemperature
      ? []
      : [{ type: 'unsupported' as const, feature: 'temperature' }];
  };
  const instance = new MockLanguageModelV3({
    modelId,
    doGenerate: async ({ temperature }) => ({ ...mockV3GenerateResult(json), warnings: answer(temperature) }) as never,
    doStream: async ({ temperature }) => {
      const { stream } = mockV3StreamResult('nothing to extract');
      const reported = answer(temperature);
      return {
        stream: stream.pipeThrough(new TransformStream({
          start: (controller) => controller.enqueue({ type: 'stream-start', warnings: reported } as never),
        })),
      } as never;
    },
  });
  return { instance, sent };
}

const judgeOnce = (instance: MockLanguageModelV3) =>
  createJudge({ model: instance }).judge(
    { transcript: [], toolsCalled: [], endedBy: 'max-turns' } as never,
    { profile: 'p', goal: 'g' },
  );

it('sends temperature 0 to a model that supports it, without deprecation warnings', async () => {
  const { instance, sent } = model('supports', true);
  await judgeOnce(instance);
  await judgeOnce(instance);
  expect(sent).toEqual([0, 0]);
  expect(warnings).toEqual([]);
});

it('stops sending temperature once the provider says the model ignores it', async () => {
  const { instance, sent } = model('ignores', false);
  await judgeOnce(instance);
  await judgeOnce(instance);
  expect(sent).toEqual([0, undefined]);
  expect(warnings).toHaveLength(1);
});

it('remembers it from field extraction too', async () => {
  const { instance, sent } = model('ignores-in-stream', false);
  const ask = collect({ id: 'ask', schema: z.object({ name: z.string() }), onComplete: () => ({ end: 'done' }) });
  const flow = defineFlow({ name: 'f', description: 'f', start: ask, nodes: [ask] });
  const runtime = createRuntime({
    agents: [defineAgent({ id: 'a', model: instance, flows: [flow] })], defaultAgentId: 'a',
    sessionStore: new MemoryStore(),
  });
  const first = await runtime.run({ sessionId: 's', kind: 'flow', flowName: 'f', input: 'one' });
  expect(sent[0]).toBe(0);
  const before = sent.length;
  await runtime.run({ sessionId: 's', runId: first.runId, input: 'two' });
  expect(sent.length).toBeGreaterThan(before);
  expect(sent.slice(before).filter((value) => value !== undefined)).toEqual([]);
});
