import { describe, expect, it } from 'bun:test';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { z } from 'zod';
import { defineAgent } from '../../src/types/agentConfig.js';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { defineTool } from '../../src/tools/effect/defineTool.js';
import {
  mockV3GenerateResult,
  mockV3MultiStepStreamModel,
} from '../helpers/mockLanguageModelV3Results.js';

function streamUsage(inputTokens: number, outputTokens: number) {
  return {
    inputTokens: {
      total: inputTokens,
      noCache: inputTokens,
      cacheRead: undefined,
      cacheWrite: undefined,
    },
    outputTokens: {
      total: outputTokens,
      text: outputTokens,
      reasoning: undefined,
    },
  };
}

function mockV3ToolCallStreamWithUsage(
  toolName: string,
  toolCallId: string,
  input: string,
  inputTokens: number,
  outputTokens: number,
) {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: 'stream-start' as const, warnings: [] },
        { type: 'tool-call' as const, toolCallId, toolName, input },
        {
          type: 'finish' as const,
          finishReason: { unified: 'tool-calls' as const, raw: undefined },
          usage: streamUsage(inputTokens, outputTokens),
        },
      ],
    }),
  };
}

function mockV3StreamWithUsage(text: string, inputTokens: number, outputTokens: number) {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: 'text-start' as const, id: 't0' },
        { type: 'text-delta' as const, id: 't0', delta: text },
        { type: 'text-end' as const, id: 't0' },
        {
          type: 'finish' as const,
          finishReason: { unified: 'stop' as const, raw: undefined },
          usage: streamUsage(inputTokens, outputTokens),
        },
      ],
    }),
  };
}

describe('llm spans', () => {
  it('records one llm span per model round-trip and reconciles tokensIn', async () => {
    const model = mockV3MultiStepStreamModel([
      () => mockV3ToolCallStreamWithUsage('lookup', 'call-llm', '{}', 100, 10),
      () => mockV3StreamWithUsage('Done.', 150, 20),
    ]);

    const lookup = defineTool({
      name: 'lookup',
      description: 'Lookup data',
      input: z.object({}),
      execute: async () => ({ ok: true }),
    });
    const agent = defineAgent({
      id: 'llm-span-agent',
      instructions: 'Use the lookup tool.',
      model,
      tools: { lookup },
    });

    const runtime = createRuntime({
      agents: [agent],
      defaultAgentId: agent.id,
      sessionStore: new MemoryStore(),
    });

    const trace = await runtime.runOnce({ sessionId: 'trace-llm-spans', input: 'Look it up' });

    const turn = trace.spans.find((span) => span.kind === 'turn');
    const llmSpans = trace.spans.filter((span) => span.kind === 'llm');

    expect(llmSpans).toHaveLength(2);
    const summedInput = llmSpans.reduce((sum, span) => sum + (span.attributes.inputTokens ?? 0), 0);
    const tokensIn = turn?.attributes.tokensIn ?? -1;
    expect(tokensIn).toBe(250);
    expect(summedInput).toBe(tokensIn);
  });

  it('records control-path llm spans on pure-dispatcher routing and reconciles tokens', async () => {
    const routerModel = new MockLanguageModelV3({
      doGenerate: async () =>
        mockV3GenerateResult(
          JSON.stringify({ action: 'transfer', agentId: 'billing', reason: 'billing' }),
          55,
        ),
    });
    const billingModel = new MockLanguageModelV3({
      doStream: async () => mockV3StreamWithUsage('Billing here.', 100, 10),
    });

    const billing = defineAgent({
      id: 'billing',
      instructions: 'Handle billing.',
      model: billingModel,
    });
    const support = defineAgent({
      id: 'support',
      instructions: 'Handle support.',
      model: billingModel,
    });
    const router = defineAgent({
      id: 'router',
      routes: [
        { agent: 'billing', when: 'billing questions' },
        { agent: 'support', when: 'general support' },
      ],
      routing: { model: routerModel },
      model: routerModel,
    });

    const runtime = createRuntime({
      agents: [router, billing, support],
      defaultAgentId: 'router',
      sessionStore: new MemoryStore(),
    });

    const trace = await runtime.runOnce({ sessionId: 'trace-route-spans', input: 'Check my invoice' });

    const turn = trace.spans.find((span) => span.kind === 'turn');
    const llms = trace.spans.filter((span) => span.kind === 'llm');
    const control = llms.find((span) => span.attributes.controlPath === true);
    expect(control).toBeDefined();
    expect(control?.attributes.inputTokens).toBe(55);
    expect(control?.parentSpanId).toBe(turn?.spanId);
  });
});
