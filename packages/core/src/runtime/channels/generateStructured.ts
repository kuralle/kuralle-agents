import {
  generateText,
  Output,
  type CallWarning,
  type LanguageModel,
  type LanguageModelUsage,
  type ModelMessage,
  type TelemetryOptions,
} from 'ai';
import type { z } from 'zod';

/** Models whose provider said it ignores `temperature`, as most reasoning models do. */
const ignoresTemperature = new Set<string>();

function modelKey(model: LanguageModel): string {
  return typeof model === 'string' ? model : `${model.provider}:${model.modelId}`;
}

/** The temperature to send, or undefined once the provider has reported it unsupported. */
export function supportedTemperature(model: LanguageModel, temperature?: number): number | undefined {
  return ignoresTemperature.has(modelKey(model)) ? undefined : temperature;
}

/** Remember a provider's "temperature is not supported" warning so it is given only once. */
export function learnFromWarnings(model: LanguageModel, warnings: readonly CallWarning[] | undefined): void {
  if (warnings?.some((warning) => warning.type === 'unsupported' && warning.feature === 'temperature')) {
    ignoresTemperature.add(modelKey(model));
  }
}

export type GenerateStructuredOptions<T> = {
  model: LanguageModel;
  schema: z.ZodType<T>;
  system?: string;
  temperature?: number;
  abortSignal?: AbortSignal;
  /** Required so that a new call site decides it: `undefined` means no run context is at hand. */
  telemetry: TelemetryOptions | undefined;
  providerOptions?: Parameters<typeof generateText>[0]['providerOptions'];
} & ({ prompt: string; messages?: never } | { messages: ModelMessage[]; prompt?: never });

/** One model call that returns an object matching `schema`. Every structured call in core uses it. */
export async function generateStructured<T>(
  options: GenerateStructuredOptions<T>,
): Promise<{ object: T; usage: LanguageModelUsage }> {
  const { model, schema, temperature, ...call } = options;
  const result = await generateText({
    ...call,
    model,
    temperature: supportedTemperature(model, temperature),
    output: Output.object({ schema }),
  });
  learnFromWarnings(model, result.warnings);
  return { object: result.output, usage: result.usage };
}
