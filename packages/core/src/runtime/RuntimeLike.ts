import type { AuditListOptions, ConversationAuditEntry } from '../audit/types.js';
import type { Session } from '../types/session.js';
import type { SessionStore } from '../session/SessionStore.js';
import type { TurnHandle } from '../types/stream.js';
import type { RunHandle, RunOptions } from './Runtime.js';

export interface RuntimeLike {
  run(opts: RunOptions): TurnHandle;
  stream(opts: RunOptions): TurnHandle;
  getSession(sessionId: string): Promise<Session | null>;
  getSessionStore(): SessionStore;
  deleteSession(sessionId: string): Promise<void>;
  abortSession(sessionId: string, reason?: string): void;
  replayAuditLog(
    sessionId: string,
    opts?: AuditListOptions,
  ): Promise<ConversationAuditEntry[]>;
  getRun?(runId: string, sessionId?: string): Promise<RunHandle | null>;
  getConversationLength?(sessionId: string): Promise<number>;
}
