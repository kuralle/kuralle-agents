// The host side of a turn: Kuralle stream parts mapped onto the events the reference web
// apps read (`web-shared/protocol.ts`), and the session helpers a host route uses to touch
// provenance state outside a run.

import { SessionManager, type Runtime, type Session, type StreamPart } from '@kuralle-agents/core';
import { STATUS_FIELD } from './tools.js';

export type AgentEventType =
  | 'text_delta'
  | 'tool_call'
  | 'tool_result'
  | 'ui'
  | 'cart_update'
  | 'change_update'
  | 'progress'
  | 'paused'
  | 'turn_complete'
  | 'error';

export interface AgentEvent {
  type: AgentEventType;
  data: Record<string, unknown>;
}

export function toSse(event: AgentEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`;
}

const SUMMARY_MAX_CHARS = 200;
const EXCERPT_MAX_CHARS = 1200;

export interface TurnSummary {
  text: string;
  toolNames: string[];
  usage: Record<string, number>;
  paused: boolean;
  failed: boolean;
}

/** Relay one Kuralle run as host events. The generator's return value summarizes the turn. */
export async function* relayTurn(
  runtime: Runtime,
  options: Parameters<Runtime['run']>[0],
): AsyncGenerator<AgentEvent, TurnSummary> {
  const handle = runtime.run(options);
  const summary: TurnSummary = { text: '', toolNames: [], usage: {}, paused: false, failed: false };
  const outcomes = new Map<string, { status: string; gate?: string }[]>();
  const started = Date.now();
  let stopReason = 'end_turn';
  try {
    for await (const part of handle.events as AsyncIterable<StreamPart>) {
      switch (part.type) {
        case 'text-delta':
          summary.text += part.payload.delta;
          yield { type: 'text_delta', data: { text: part.payload.delta } };
          break;
        case 'tool-call': {
          const args = (part.payload.args && typeof part.payload.args === 'object' ? { ...(part.payload.args as Record<string, unknown>) } : {}) as Record<string, unknown>;
          const label = args[STATUS_FIELD];
          delete args[STATUS_FIELD];
          summary.toolNames.push(part.payload.toolName);
          const data: Record<string, unknown> = { tool: part.payload.toolName, id: part.payload.toolCallId ?? '', input: args };
          if (typeof label === 'string' && label) data.label = label;
          yield { type: 'tool_call', data };
          break;
        }
        case 'custom': {
          const name = String(part.payload.name);
          const data = (part.payload.data ?? {}) as Record<string, unknown>;
          if (name === 'tool_outcome') {
            const tool = String(data.tool);
            const queue = outcomes.get(tool) ?? [];
            queue.push({ status: String(data.status ?? 'ok'), gate: typeof data.gate === 'string' ? data.gate : undefined });
            outcomes.set(tool, queue);
          } else if (name === 'ui' || name === 'cart_update' || name === 'change_update' || name === 'progress') {
            yield { type: name, data };
          }
          break;
        }
        case 'tool-result': {
          if (part.payload.preliminary) break;
          const tool = part.payload.toolName;
          const outcome = outcomes.get(tool)?.shift() ?? { status: 'ok' };
          const text = typeof part.payload.result === 'string' ? part.payload.result : JSON.stringify(part.payload.result ?? '');
          const refused = outcome.status !== 'ok';
          const keepText = refused || text.length < SUMMARY_MAX_CHARS;
          const data: Record<string, unknown> = {
            tool,
            id: part.payload.toolCallId ?? '',
            summary: keepText ? text : 'ok',
            is_error: outcome.status === 'error',
            status: outcome.status,
          };
          if (outcome.gate) data.reason = outcome.gate;
          if (!keepText) data.excerpt = text.slice(0, EXCERPT_MAX_CHARS);
          yield { type: 'tool_result', data };
          break;
        }
        case 'paused':
          summary.paused = true;
          stopReason = 'paused';
          yield {
            type: 'paused',
            data: {
              request_id: part.payload.interrupt.requestId,
              kind: part.payload.interrupt.kind,
              title: part.payload.interrupt.display.title,
              description: part.payload.interrupt.display.description ?? null,
              tool: part.payload.interrupt.operation?.toolName ?? null,
              args: part.payload.interrupt.operation?.args ?? null,
            },
          };
          break;
        case 'error':
          // A mid-stream error part is recoverable (an invalid tool argument the model then
          // corrects); a turn that actually fails throws from `await handle` below.
          break;
        case 'done':
          if (part.payload.usage) {
            summary.usage = {
              input_tokens: part.payload.usage.inputTokens ?? 0,
              output_tokens: part.payload.usage.outputTokens ?? 0,
              cache_read_input_tokens: part.payload.usage.cacheReadTokens ?? 0,
              cache_creation_input_tokens: part.payload.usage.cacheWriteTokens ?? 0,
            };
          }
          break;
        default:
          break;
      }
    }
    await handle;
  } catch (error) {
    summary.failed = true;
    stopReason = 'error';
    console.error('[commerce] turn failed:', error);
    yield { type: 'error', data: { message: 'An error occurred. Please try again.' } };
  }
  yield {
    type: 'turn_complete',
    data: { stop_reason: stopReason, usage: summary.usage, elapsed_ms: Date.now() - started, results_cleared: 0 },
  };
  return summary;
}

/** Load the session a host route needs, creating it on first touch so provenance written by a
 *  button (an add, an approval) is there when the next turn runs. */
export async function loadSession(runtime: Runtime, sessionId: string, userId: string): Promise<Session> {
  const store = runtime.getSessionStore();
  const manager = new SessionManager(store, runtime.getDefaultAgentId());
  const session = await manager.getOrCreate(sessionId, userId);
  // A freshly created session comes back without the stored version the save CAS expects.
  return (await store.get(session.id)) ?? session;
}

export async function saveSession(runtime: Runtime, session: Session): Promise<void> {
  await runtime.getSessionStore().save(session);
}
