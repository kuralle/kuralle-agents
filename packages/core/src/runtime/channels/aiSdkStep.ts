import { streamText } from 'ai';
import { applyPromptCache } from '../promptCache.js';
import { assertNoSystemRoleInModelMessages } from '../modelMessagesGuard.js';
import { learnFromWarnings, supportedTemperature } from './generateStructured.js';
import type { ModelStep } from './ConversationLoop.js';
import { createTextBlockJoiner } from './textBlocks.js';

/** One inference. Tools are declarations only. The conversation owns their execution. */
export const aiSdkStep: ModelStep = async (request, emit) => {
  const { model, sessionId, messages, tools, system, volatileSystemBlocks, temperature, abortSignal, telemetry } = request;
  const cached = applyPromptCache({ model, sessionId, messages, tools, stableSystem: system, volatileSystemBlocks });
  assertNoSystemRoleInModelMessages(cached.messages, 'streamText');
  const surface = cached.tools ?? tools;
  const declarations = surface && Object.fromEntries(
    Object.entries(surface).map(([name, tool]) => [name, { ...tool, execute: undefined }]),
  );
  const result = streamText({
    model,
    system: cached.system,
    messages: cached.messages,
    tools: declarations,
    toolOrder: declarations ? Object.keys(declarations).sort() : undefined,
    temperature: supportedTemperature(model, temperature),
    abortSignal,
    providerOptions: cached.providerOptions,
    telemetry,
  });
  const text = createTextBlockJoiner(emit);
  for await (const part of result.stream) {
    abortSignal?.throwIfAborted();
    if (part.type === 'text-start') text.startBlock();
    if (part.type === 'text-delta') text.push(part.text);
    if (part.type === 'error') throw part.error;
  }
  abortSignal?.throwIfAborted();
  const step = await result.finalStep;
  learnFromWarnings(model, step.warnings);
  return {
    finishReason: step.finishReason,
    // The SDK answers a call it finds invalid by itself. The conversation answers every call.
    messages: step.response.messages.filter(({ role }) => role !== 'tool'),
    calls: step.toolCalls,
    usage: step.usage,
  };
};
