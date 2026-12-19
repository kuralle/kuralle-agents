import { registerTelemetry, type Telemetry, type TelemetryOptions } from 'ai';
import { OpenTelemetry } from '@ai-sdk/otel';
import type { Tracer } from '@opentelemetry/api';

/**
 * Opt-in AI SDK OpenTelemetry wiring. Kuralle never registers `@ai-sdk/otel` at
 * import time — v7 traces by default once an integration is registered, so
 * registration is explicit (this helper or `HarnessConfig.aiSdkTelemetry`).
 */
export interface AiSdkTelemetryConfig {
  /** When true, register `@ai-sdk/otel` for this process. Default false. */
  enabled?: boolean;
  /** Passed to the OpenTelemetry integration constructor — not per-call telemetry. */
  tracer?: Tracer;
  /**
   * Record prompts, messages and tool inputs on spans. Default true. When either setting is
   * false, error messages are withheld too, because they can quote the content.
   */
  recordInputs?: boolean;
  /** Record generated text, objects and tool results on spans. Default true. */
  recordOutputs?: boolean;
}

let registered = false;

/**
 * What a call records when it states no preference of its own: the strictest setting of any
 * runtime in this process. Calls made outside a run (embedding, reranking, evaluation) and the
 * user's own AI SDK calls report to the same integration without carrying a runtime's settings.
 */
const unstated = { recordInputs: true, recordOutputs: true };

function withRecordingSettings(event: unknown): unknown {
  if (typeof event !== 'object' || event === null) return event;
  const original = event as Record<string, unknown>;
  const recordInputs = original.recordInputs ?? unstated.recordInputs;
  const recordOutputs = original.recordOutputs ?? unstated.recordOutputs;
  const settled = Object.assign(Object.create(Object.getPrototypeOf(event)), event, { recordInputs, recordOutputs });
  if (recordInputs && recordOutputs) return settled;
  // Provider and tool errors quote the content that caused them, and spans record the message.
  if (original.error != null) settled.error = withoutMessage(original.error);
  const toolOutput = original.toolOutput as { error?: unknown } | undefined;
  if (toolOutput?.error != null) settled.toolOutput = { ...toolOutput, error: withoutMessage(toolOutput.error) };
  return settled;
}

function withoutMessage(error: unknown): Error {
  const safe = new Error('Message withheld by telemetry settings');
  if (error instanceof Error) safe.name = error.name;
  return safe;
}

/** Applies {@link withRecordingSettings} to every event the integration receives. */
function withPrivacySettings(integration: Telemetry): Telemetry {
  return new Proxy(integration, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      return (event: unknown) => value.call(target, withRecordingSettings(event));
    },
  });
}

export function registerAiSdkOpenTelemetry(options?: Pick<AiSdkTelemetryConfig, 'tracer'>): void {
  if (registered) return;
  registerTelemetry(withPrivacySettings(new OpenTelemetry({ tracer: options?.tracer })));
  registered = true;
}

/** @internal Test-only reset; not part of the public API surface. */
export function resetAiSdkOpenTelemetryRegistrationForTests(): void {
  registered = false;
  unstated.recordInputs = true;
  unstated.recordOutputs = true;
  delete (globalThis as { AI_SDK_TELEMETRY_INTEGRATIONS?: unknown[] }).AI_SDK_TELEMETRY_INTEGRATIONS;
}

export function normalizeAiSdkTelemetryConfig(
  config: AiSdkTelemetryConfig | boolean | undefined,
): AiSdkTelemetryConfig | undefined {
  if (config === true) return { enabled: true };
  if (config === false || config == null) return undefined;
  return config.enabled === false ? undefined : config;
}

export function resolveAiSdkTelemetryOptions(
  config: AiSdkTelemetryConfig | boolean | undefined,
  functionId: string,
): TelemetryOptions | undefined {
  const normalized = normalizeAiSdkTelemetryConfig(config);
  if (!normalized?.enabled) return undefined;
  return {
    isEnabled: true,
    functionId,
    recordInputs: normalized.recordInputs ?? true,
    recordOutputs: normalized.recordOutputs ?? true,
  };
}

export function ensureAiSdkTelemetryRegistered(config: AiSdkTelemetryConfig | boolean | undefined): void {
  const normalized = normalizeAiSdkTelemetryConfig(config);
  if (!normalized?.enabled) return;
  unstated.recordInputs &&= normalized.recordInputs ?? true;
  unstated.recordOutputs &&= normalized.recordOutputs ?? true;
  registerAiSdkOpenTelemetry({ tracer: normalized.tracer });
}
