import { z } from 'zod';
import type { LanguageModel, ModelMessage, TelemetryOptions } from 'ai';
import type { AgentConfig } from '../types/agentConfig.js';
import type { Route } from '../types/route.js';
import type { RunState } from './durable/types.js';
import { collectTransferTargets } from './hostControlTools.js';
import { instrumentedGenerateStructured } from './channels/instrumentModelCall.js';
import type { StreamPart } from '../types/stream.js';
import type { RunStore } from './durable/RunStore.js';

export interface HostGuardVerdict {
  action: 'keep' | 'transfer';
  targetAgentId?: string;
  reason?: string;
  confidence?: number;
}

const dispatcherSchema = z.object({
  action: z.enum(['transfer']),
  agentId: z.union([z.string(), z.null()]),
  reason: z.union([z.string(), z.null()]),
});

const guardSchema = z.object({
  action: z.enum(['keep', 'transfer']),
  agentId: z.union([z.string(), z.null()]),
  reason: z.union([z.string(), z.null()]),
  confidence: z.union([z.number(), z.null()]),
});

export const DEFAULT_CLASSIFIER_CONTEXT_MESSAGES = 6;

export interface ClassifyHostOptions {
  agent: AgentConfig;
  run: RunState;
  model: LanguageModel;
  allowKeep: boolean;
  contextMessageLimit?: number;
  emit?: (part: StreamPart) => void;
  abortSignal?: AbortSignal;
  runStore?: RunStore;
  telemetry?: TelemetryOptions;
}

/**
 * Pure-dispatcher routing classifier — invoked ONLY when an agent has NO local
 * answering surface (i.e. a dedicated triage dispatcher with specialist targets),
 * or when an answering agent produced neither text nor a tool call.
 */
export async function classifyHostTarget(options: ClassifyHostOptions): Promise<HostGuardVerdict> {
  const { agent, run, model, allowKeep } = options;
  const routes = agent.routes ?? [];
  const transferTargets = collectTransferTargets(agent);
  const latestUser = latestUserMessage(run.messages);

  if (!latestUser || transferTargets.length === 0) {
    return { action: 'keep', confidence: 1 };
  }

  if (!allowKeep && transferTargets.length === 1) {
    options.abortSignal?.throwIfAborted();
    return { action: 'transfer', targetAgentId: transferTargets[0]!.id };
  }

  const recentContext = formatRecentConversation(
    run.messages,
    options.contextMessageLimit ?? DEFAULT_CLASSIFIER_CONTEXT_MESSAGES,
  );
  const routeLines = routes
    .filter((r) => r.agent)
    .map((route, index) => `- route ${index + 1} -> agent "${route.agent}" when: ${route.when}`)
    .join('\n');
  const transferLines = transferTargets
    .map((t) => `- agent "${t.id}": ${t.descriptions.join('; ')}`)
    .join('\n');

  const schema = allowKeep ? guardSchema : dispatcherSchema;
  const actionHint = allowKeep
    ? 'Return keep, or transfer with agentId.'
    : 'Return transfer with agentId. Do not return keep.';

  try {
    const object = await instrumentedGenerateStructured(
      {
        emit: options.emit ?? (() => {}),
        abortSignal: options.abortSignal,
        telemetry: options.telemetry,
        runState: run,
        runStore: options.runStore,
      },
      {
        model,
        schema,
        temperature: 0,
        controlPath: true,
        system:
          'You are an internal routing classifier. Choose exactly one action. ' +
          'Output schema fields only — never user-facing prose. ' +
          'Reason over semantic descriptions in any language.',
        prompt:
          (recentContext ? `Recent conversation:\n${recentContext}\n\n` : `User message:\n${latestUser}\n\n`) +
          (routeLines ? `Routes:\n${routeLines}\n\n` : '') +
          `Transfer targets:\n${transferLines}\n\n` +
          actionHint,
        abortSignal: options.abortSignal,
      },
    );

    const confidence =
      allowKeep && 'confidence' in object && typeof object.confidence === 'number'
        ? object.confidence
        : undefined;

    if (object.action === 'transfer' && object.agentId && isValidTransferTarget(agent, object.agentId)) {
      return {
        action: 'transfer',
        targetAgentId: object.agentId,
        reason: object.reason ?? undefined,
        confidence,
      };
    }

    if (!allowKeep) {
      return fallbackTransfer(agent, routes, 'invalid-pick', options.emit);
    }
    return { action: 'keep', confidence: confidence ?? 1 };
  } catch (error) {
    const aborted = options.abortSignal?.aborted || (error instanceof Error && error.name === 'AbortError');
    if (!allowKeep && !aborted) {
      return fallbackTransfer(agent, routes, 'model-error', options.emit);
    }
    throw error;
  }
}

function fallbackTransfer(
  agent: AgentConfig,
  routes: Route[],
  reason: 'invalid-pick' | 'model-error',
  emit?: ClassifyHostOptions['emit'],
): HostGuardVerdict {
  const target = routes.find((r) => r.agent && isValidTransferTarget(agent, r.agent))?.agent
    ?? collectTransferTargets(agent)[0]?.id;
  if (!target) {
    throw new Error('Pure dispatcher could not resolve a valid transfer target');
  }
  emit?.({
    channel: 'internal',
    type: 'custom',
    payload: { name: 'classifier-fallback', data: { reason, action: 'transfer', targetAgentId: target } },
  });
  return { action: 'transfer', targetAgentId: target, reason: 'classifier-fallback' };
}

function isValidTransferTarget(agent: AgentConfig, targetId: string): boolean {
  return collectTransferTargets(agent).some((t) => t.id === targetId);
}

function formatMessageContent(message: ModelMessage): string {
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
      .map((part) => part.text)
      .join('');
  }
  return '';
}

export function formatRecentConversation(
  messages: ModelMessage[],
  limit = DEFAULT_CLASSIFIER_CONTEXT_MESSAGES,
): string {
  return messages
    .slice(-limit)
    .map((m) => {
      const content = formatMessageContent(m);
      return content.trim() ? `${m.role}: ${content}` : undefined;
    })
    .filter((line): line is string => line != null)
    .join('\n');
}

function latestUserMessage(messages: ModelMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === 'user') {
      const text = formatMessageContent(m);
      if (text) return text;
    }
  }
  return undefined;
}
