import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { defaultSettingsMiddleware, wrapLanguageModel, type LanguageModel, type LanguageModelMiddleware } from 'ai';

const AGENT_MODEL = 'gpt-6-luna';
const JUDGE_MODEL = 'deepseek-ai/DeepSeek-V4.1-Flash-1214';
const PARASAIL_BASE_URL = 'https://api.parasail.io/v1';

type Fetch = typeof globalThis.fetch;

/**
 * Keeps one reply per turn: the last text the model writes, once its tools have returned.
 *
 * A model step can hold several texts, and words next to tool calls. Kuralle joins them all into one
 * reply, so a customer would read "Shall I raise a dispute?I've raised a dispute", or a sentence
 * twice. Leaving out the words that accompany a tool call also keeps them from the model's own
 * history, so its next step writes the whole reply. Replies are sent complete, so holding the text
 * back delays nothing.
 */
export const oneReply: LanguageModelMiddleware = {
  specificationVersion: 'v4',
  wrapGenerate: async ({ doGenerate }) => {
    const result = await doGenerate();
    const callsTools = result.content.some((part) => part.type === 'tool-call');
    const lastText = result.content.findLast((part) => part.type === 'text');
    return { ...result, content: result.content.filter((part) => part.type !== 'text' || (part === lastText && !callsTools)) };
  },
  wrapStream: async ({ doStream }) => {
    const { stream, ...rest } = await doStream();
    type Part = typeof stream extends ReadableStream<infer P> ? P : never;
    let lastText: Part[] = [];
    let callsTools = false;
    return {
      ...rest,
      stream: stream.pipeThrough(
        new TransformStream<Part, Part>({
          transform(part, controller) {
            if (part.type === 'text-start') lastText = [];
            if (part.type === 'text-start' || part.type === 'text-delta' || part.type === 'text-end') {
              lastText.push(part);
              return;
            }
            if (part.type === 'tool-call') callsTools = true;
            if (part.type === 'finish' && !callsTools) for (const text of lastText) controller.enqueue(text);
            controller.enqueue(part);
          },
        }),
      ),
    };
  },
};

/**
 * The model that talks to customers.
 *
 * `gpt-6-luna` reasons at `medium` effort unless told otherwise, which adds seconds to every
 * chat turn. Setting the effort on the model, not on each call, covers every request Kuralle
 * makes with it: replies, memory extraction, handoff summaries and output checks.
 */
export function createAgentModel(apiKey: string, fetch?: Fetch): LanguageModel {
  return wrapLanguageModel({
    model: createOpenAI({ apiKey, fetch }).responses(AGENT_MODEL),
    middleware: [
      defaultSettingsMiddleware({ settings: { providerOptions: { openai: { reasoningEffort: 'none' } } } }),
      oneReply,
    ],
  });
}

/** The model that scores conversations. A different vendor from the agent, so it does not grade itself. */
export function createJudgeModel(apiKey: string, fetch?: Fetch): LanguageModel {
  return createOpenAICompatible({
    name: 'parasail',
    baseURL: PARASAIL_BASE_URL,
    apiKey,
    fetch,
    supportsStructuredOutputs: true,
  })(JUDGE_MODEL);
}
