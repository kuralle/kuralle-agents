import type { LanguageModel } from 'ai';
import type { RunState } from '../runtime/durable/types.js';
import type { Session } from '../types/session.js';

export type EscalationReason = 'low-confidence' | 'user-request' | 'frustration' | 'tool-call' | 'safety-block';

export type EscalationOutcome = (
  | { status: 'queued'; queueId: string; estimatedWaitSec?: number }
  | { status: 'connected'; operatorId: string }
  | { status: 'failed'; error: string }
) & {
  /** What to tell the user about this handoff. Used when the agent supplied no `userMessage`. */
  userMessage?: string;
};

export interface EscalationMessageContext {
  session: Session;
  runState: RunState;
  /** Why the conversation was handed off. Not set on held turns. */
  reason?: string;
}

/** Fixed text, or a function that picks the text for this conversation, such as by language. */
export type EscalationMessage =
  | string
  | ((ctx: EscalationMessageContext) => string | Promise<string>);

/**
 * The handoff package built when a conversation escalates to a human:
 * everything the receiving agent needs to take over without re-asking.
 */
export interface EscalationRequest {
  sessionId: string;
  userId?: string;
  agentId: string;
  /** Free-form reason from the triggering control (tool call, validator, flow transition). */
  reason: string;
  /** Typed category when the trigger provided one. */
  category?: EscalationReason;
  /** LLM-generated handoff brief (when summarization is enabled and a model is available). */
  summary?: string;
  /** Collected flow state snapshot (internal `__`-prefixed keys excluded). */
  state: Record<string, unknown>;
  /** Recent conversation tail as a text projection, oldest first. */
  recentMessages: Array<{ role: string; content: string }>;
  /** ISO8601 timestamp. */
  at: string;
}

/**
 * Host-provided escalation sink: queue a ticket, claim thread ownership,
 * page an operator. Must not throw for expected failures — return
 * `{ status: 'failed', error }` instead (the runtime also catches).
 */
export type EscalationHandler = (request: EscalationRequest) => Promise<EscalationOutcome>;

export interface EscalationConfig {
  handler: EscalationHandler;
  /** Generate the LLM handoff brief. Default: true. */
  summarize?: boolean;
  /** Summary model. Default: the active agent's controlModel → model → defaultModel. */
  model?: LanguageModel;
  /** Recent messages included in the request. Default: 12. */
  recentMessageCount?: number;
  /**
   * Sent when a conversation is handed to a human and neither the agent nor the handler supplied
   * a `userMessage`. Default: `HANDOFF_TO_HUMAN_MESSAGE` (English).
   */
  handoffMessage?: EscalationMessage;
  /** Sent on each turn that arrives while a human holds the conversation. Default: `HELD_FOR_HUMAN_MESSAGE` (English). */
  heldForHumanMessage?: EscalationMessage;
}
