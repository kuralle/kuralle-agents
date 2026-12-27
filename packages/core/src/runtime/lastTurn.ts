import type { ModelMessage } from 'ai';
import { unstampProcedureSummaries, withdrawConfirmations } from '../harness/procedure.js';
import { clearRunLease } from './durable/runLease.js';
import type { InterruptRequest, RunState } from './durable/types.js';
import { consumeTurnNotes } from './systemNotes.js';

/** What the user really got of a turn, for hosts that can deliver less than was written. */
export interface TurnCorrection {
  /**
   * What the assistant said to the user since the turn opened, one entry per message. Include lines
   * that the application said itself. Empty when the user received nothing.
   */
  received: readonly string[];
  /** The reply stopped before its end, so the user has not seen the values it was reading back. */
  cutShort?: boolean;
  /**
   * The user took their message back, for example because it was only the start of a longer one. An
   * action that the message confirmed, and that still waits for approval, no longer runs.
   */
  withdrawInput?: boolean;
}

/** Marks the user message that `messages` ends with as the start of the turn. */
export function openLastTurn(run: RunState, id: string | undefined, hasInput: boolean): void {
  const start = hasInput
    ? run.messages.map(({ role }) => role).lastIndexOf('user')
    : run.messages.length;
  run.lastTurn = { id, start, hasInput };
}

/** Finds the start of the turn again after `messages` were replaced. */
export function moveLastTurn(run: RunState, before: readonly ModelMessage[]): void {
  if (!run.lastTurn) return;
  const opening = run.lastTurn.hasInput ? before[run.lastTurn.start] : undefined;
  const start = opening ? run.messages.indexOf(opening) : -1;
  run.lastTurn =
    start < 0
      ? { id: run.lastTurn.id, start: run.messages.length, hasInput: false }
      : { ...run.lastTurn, start };
}

/** Tool work is a fact, so it stays whatever the user received of the words around it. */
export function applyTurnCorrection(
  run: RunState,
  { start, hasInput, id }: NonNullable<RunState['lastTurn']>,
  { received, cutShort, withdrawInput }: TurnCorrection,
): void {
  const heard = received.filter((text) => text.trim());
  const replyStart = start + (hasInput ? 1 : 0);
  const keepsInput = hasInput && !withdrawInput;
  run.messages = [
    ...run.messages.slice(0, keepsInput ? replyStart : start),
    ...run.messages.slice(replyStart).flatMap(withoutWords),
    ...heard.map((content) => ({ role: 'assistant' as const, content })),
  ];
  for (let request: InterruptRequest | undefined = run.waitingFor; request; request = request.resumes) {
    request.continuation = request.continuation?.flatMap(withoutWords);
  }
  run.lastTurn = { id, start, hasInput: keepsInput };
  if (cutShort || heard.length === 0) unstampProcedureSummaries(run.state);
  if (withdrawInput) withdrawConfirmations(run.state);
  // A retry of a request that the user got nothing of must still answer it.
  if (heard.length > 0 || withdrawInput) completeDelivery(run, heard.join('\n\n'));
  releaseTurn(run);
}

/** Turns the accepted delivery into the receipt that answers its retries. */
export function completeDelivery(runState: RunState, text: string): void {
  if (!runState.pendingDelivery) return;
  const { key, requestHash } = runState.pendingDelivery;
  runState.lastDelivery = { key, requestHash, text };
  delete runState.pendingDelivery;
}

/** Ends a turn that will not run on, although it may never have closed itself. */
export function releaseTurn(run: RunState): void {
  consumeTurnNotes(run);
  if (!run.waitingFor) delete run.wake;
  if (run.status === 'running') run.status = 'idle';
  clearRunLease(run);
}

function withoutWords(message: ModelMessage): ModelMessage[] {
  if (message.role === 'tool') return [message];
  if (message.role !== 'assistant' || typeof message.content === 'string') return [];
  if (!message.content.some((part) => part.type === 'tool-call')) return [];
  return [{ ...message, content: message.content.filter((part) => part.type !== 'text') }];
}
