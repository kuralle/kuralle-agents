import type { Session } from '../types/index.js';
import type { AuditListOptions, ConversationAuditEntry } from '../audit/types.js';

export class StaleWriteError extends Error {
  readonly sessionId: string;
  readonly expectedVersion: number;
  readonly actualVersion: number;

  constructor(sessionId: string, expectedVersion: number, actualVersion: number) {
    super(
      `Stale write for session ${sessionId}: expected version ${expectedVersion}, stored version is ${actualVersion}`,
    );
    this.name = 'StaleWriteError';
    this.sessionId = sessionId;
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }
}

export interface SessionListWindow {
  from?: Date;
  to?: Date;
}

export interface SessionStore {
  get(id: string): Promise<Session | null>;
  /** A CAS store may return the committed, caller-owned snapshot for the next
   * version-checked write. Legacy stores returning void are read back instead. */
  save(session: Session): Promise<Session | void>;
  delete(id: string): Promise<void>;
  list(userId?: string): Promise<Session[]>;
  listSessions?(window?: SessionListWindow, filter?: (session: Session) => boolean): Promise<Session[]>;
  cleanup?(maxAgeMs: number): Promise<number>;
  appendAuditEntry?(sessionId: string, entry: ConversationAuditEntry): Promise<void>;
  listAuditEntries?(sessionId: string, opts?: AuditListOptions): Promise<ConversationAuditEntry[]>;
}
