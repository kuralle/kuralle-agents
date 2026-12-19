import { RunMutex, SessionMutex } from './SessionMutex.js';
import type { RunOptions } from './Runtime.js';

interface Turn {
  controller: AbortController;
  userId?: string;
  inputId?: string;
}

/** One per host instance, including hosts which rebuild a runtime on every request. */
export class TurnCoordinator {
  readonly sessions = new SessionMutex();
  readonly runs = new RunMutex();
  private readonly active = new Map<string, Set<Turn>>();

  register(session: string, opts: RunOptions, controller: AbortController): () => void {
    const turns = this.active.get(session) ?? new Set<Turn>();
    const conversational = opts.input !== undefined && !opts.signalDelivery && !opts.runId && opts.kind !== 'flow';
    const inputId = conversational ? opts.idempotencyKey : undefined;
    const turn = { controller, userId: opts.userId, inputId };
    if (opts.supersedes && inputId && opts.supersedes !== inputId && !controller.signal.aborted) {
      for (const prior of turns) {
        if (prior.userId === turn.userId && prior.inputId === opts.supersedes) {
          prior.controller.abort(new DOMException('Superseded by a correction', 'AbortError'));
        }
      }
    }
    turns.add(turn);
    this.active.set(session, turns);
    return () => {
      turns.delete(turn);
      if (!turns.size) this.active.delete(session);
    };
  }

  abortSession(session: string, reason?: string): boolean {
    const turns = this.active.get(session);
    if (!turns) return false;
    for (const turn of [...turns]) turn.controller.abort(reason);
    return true;
  }
}
