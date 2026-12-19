import { afterEach, beforeEach, expect, it } from 'bun:test';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { embed, generateText, registerTelemetry } from 'ai';
import { MockEmbeddingModelV3, MockLanguageModelV3 } from 'ai/test';
import { createGroundingValidator } from '../../src/capabilities/validators/groundingValidator.js';
import { createModerationGuard } from '../../src/processors/builtin/moderationGuard.js';
import { createRuntime, defineAgent, MemoryStore, type AiSdkTelemetryConfig } from '../../src/index.js';
import { resetAiSdkOpenTelemetryRegistrationForTests } from '../../src/telemetry/aiSdkOtel.js';
import { mockV3GenerateResult, mockV3ReplyModel } from '../helpers/mockLanguageModelV3Results.js';

beforeEach(resetAiSdkOpenTelemetryRegistrationForTests);
afterEach(resetAiSdkOpenTelemetryRegistrationForTests);

function traced(settings: AiSdkTelemetryConfig, agent: Partial<Parameters<typeof defineAgent>[0]> = {}) {
  const exporter = new InMemorySpanExporter();
  const tracer = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }).getTracer('t');
  const runtime = createRuntime({
    agents: [defineAgent({ id: 'a', instructions: 'SECRET-SYSTEM', model: mockV3ReplyModel('SECRET-OUT'), ...agent })],
    defaultAgentId: 'a', sessionStore: new MemoryStore(),
    aiSdkTelemetry: { enabled: true, tracer, ...settings },
  });
  const recorded = () =>
    JSON.stringify(exporter.getFinishedSpans().map(({ name, attributes, events, status }) => ({ name, attributes, events, status })));
  return { runtime, recorded };
}

async function turn(settings: AiSdkTelemetryConfig) {
  const { runtime, recorded } = traced(settings);
  await runtime.run({ sessionId: 's', input: 'my card is SECRET-IN' });
  return recorded();
}

it('keeps prompts and replies off spans when recording is off', async () => {
  const spans = await turn({ recordInputs: false, recordOutputs: false });
  expect(spans).toContain('kuralle.run');
  expect(spans).not.toContain('SECRET');
});

it('applies each setting on its own, and records both by default', async () => {
  const outputsOff = await turn({ recordOutputs: false });
  expect(outputsOff).toContain('SECRET-IN');
  expect(outputsOff).not.toContain('SECRET-OUT');
  resetAiSdkOpenTelemetryRegistrationForTests();
  const both = await turn({});
  expect(both).toContain('SECRET-IN');
  expect(both).toContain('SECRET-OUT');
});

it('covers calls made outside a run, and their errors', async () => {
  const { recorded } = traced({ recordInputs: false, recordOutputs: false });
  await embed({
    model: new MockEmbeddingModelV3({ doEmbed: async () => ({ embeddings: [[0.12345]], warnings: [] }) }),
    value: 'SECRET-QUERY',
  });
  await generateText({ model: mockV3ReplyModel('SECRET-OUT'), prompt: 'SECRET-IN' }).catch(() => {});
  const failing = new MockLanguageModelV3({ doGenerate: async () => { throw new TypeError('cannot parse SECRET-IN'); } });
  await expect(generateText({ model: failing, prompt: 'SECRET-IN', maxRetries: 0 })).rejects.toThrow('cannot parse SECRET-IN');
  expect(recorded()).toContain('TypeError');
  expect(recorded()).not.toContain('SECRET');
  expect(recorded()).not.toContain('0.12345');
});

it('a second runtime that records everything does not loosen the first', async () => {
  const { recorded } = traced({ recordInputs: false, recordOutputs: false });
  traced({});
  await generateText({ model: mockV3ReplyModel('x'), prompt: 'SECRET-IN' }).catch(() => {});
  expect(recorded()).not.toContain('SECRET');
});

it("hands the settings to the user's own integration on every call of a turn", async () => {
  const starts: Array<{ functionId?: string; recordInputs?: boolean; recordOutputs?: boolean }> = [];
  const judge = (json: string) => new MockLanguageModelV3({ doGenerate: async () => mockV3GenerateResult(json) as never });
  const { runtime } = traced({ recordInputs: false, recordOutputs: false }, {
    guardrails: { input: [createModerationGuard({ model: judge('{"flagged":false,"category":null,"rationale":null}') })] },
    validate: [createGroundingValidator({
      model: judge('{"verdict":"grounded","rewrittenOutput":null,"rationale":null,"confidence":1}'),
    })],
  });
  registerTelemetry({ onStart: (event) => { starts.push(event as never); } });
  await runtime.run({ sessionId: 's', input: 'SECRET-IN' });
  expect(starts).toHaveLength(3);
  for (const start of starts) {
    expect(start).toMatchObject({ functionId: 'kuralle.run', recordInputs: false, recordOutputs: false });
  }
});
