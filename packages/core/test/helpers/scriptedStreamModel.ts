import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { extractPromptText, extractSystemFromPrompt } from './mockLanguageModelV3Results.js';

/** One model step: text blocks (each block is one string or its deltas) and/or tool calls. */
export interface ScriptedStep {
  text?: string | ReadonlyArray<string | readonly string[]>;
  tools?: ReadonlyArray<{ name: string; input: Record<string, unknown> }>;
  /** The provider fails instead of answering. */
  error?: Error;
  /** The provider never answers, as when the process dies while it waits. */
  hang?: boolean;
}

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

let models = 0;

/**
 * Plays `steps` in order, one per model call, and records what each call was shown. A function
 * decides each step from what the model is shown, as a real model does.
 */
export function scriptedStreamModel(
  steps: readonly ScriptedStep[] | ((shown: string, call: number) => ScriptedStep),
) {
  const calls: Array<{ system: string; prompt: string }> = [];
  // A provider never gives two calls the same id, also not after a restart.
  const id = ++models;
  const model = new MockLanguageModelV3({
    doStream: async ({ prompt }) => {
      const shown = extractPromptText(prompt);
      const step = typeof steps === 'function' ? steps(shown, calls.length) : steps[calls.length];
      calls.push({ system: extractSystemFromPrompt(prompt) ?? '', prompt: shown });
      if (!step) throw new Error(`Unexpected model call #${calls.length}`);
      if (step.error) throw step.error;
      if (step.hang) return new Promise<never>(() => undefined);
      const blocks = typeof step.text === 'string' ? [step.text] : (step.text ?? []);
      return {
        stream: simulateReadableStream({
          initialDelayInMs: null,
          chunkDelayInMs: null,
          chunks: [
            ...blocks.flatMap((block, index) => [
              { type: 'text-start' as const, id: `t${index}` },
              ...(typeof block === 'string' ? [block] : block).map((delta) => ({
                type: 'text-delta' as const,
                id: `t${index}`,
                delta,
              })),
              { type: 'text-end' as const, id: `t${index}` },
            ]),
            ...(step.tools ?? []).map((call, index) => ({
              type: 'tool-call' as const,
              toolCallId: `call-${id}-${calls.length}-${index}`,
              toolName: call.name,
              input: JSON.stringify(call.input),
            })),
            {
              type: 'finish' as const,
              finishReason: {
                unified: step.tools?.length ? ('tool-calls' as const) : ('stop' as const),
                raw: undefined,
              },
              usage,
            },
          ],
        }),
      };
    },
  });
  return { model, calls };
}
