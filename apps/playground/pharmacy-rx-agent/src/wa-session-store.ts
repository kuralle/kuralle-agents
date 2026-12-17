import { reviveSession, StaleWriteError, type Session, type SessionStore } from '@kuralle-agents/core';

/**
 * Minimal DO-SQLite SessionStore: persists the whole Session as a JSON row.
 *
 * The durable run journal (`session.durableRuns`) is a plain property, so it is
 * serialized with the rest of the session — that's what gives suspend/resume +
 * exactly-once-modulo-idempotency across DO eviction (a `/wa-pay` click can land on a cold DO).
 *
 * Dates (`createdAt`/`updatedAt`/handoff timestamps) don't survive JSON, so we
 * revive them on read — same approach the framework's BridgeSessionStore takes.
 */
type SqlLike = {
  exec: (query: string, ...bindings: unknown[]) => { toArray: () => Array<Record<string, unknown>> };
};

export class SqlSessionStore implements SessionStore {
  constructor(private readonly sql: SqlLike) {
    this.sql.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  }

  async get(id: string): Promise<Session | null> {
    const rows = this.sql.exec('SELECT data FROM sessions WHERE id = ?', id).toArray();
    if (rows.length === 0) return null;
    return reviveSession(rows[0].data);
  }

  async save(session: Session): Promise<Session> {
    const [row] = this.sql.exec('SELECT data FROM sessions WHERE id = ?', session.id).toArray();
    const stored = row ? reviveSession(row.data).version ?? 0 : 0;
    const expected = session.version ?? 0;
    if (expected !== stored) throw new StaleWriteError(session.id, expected, stored);
    const committed = { ...session, updatedAt: new Date(), version: expected + 1 };
    this.sql.exec(
      'INSERT OR REPLACE INTO sessions (id, data) VALUES (?, ?)',
      session.id,
      JSON.stringify(committed),
    );
    return committed;
  }

  async delete(id: string): Promise<void> {
    this.sql.exec('DELETE FROM sessions WHERE id = ?', id);
  }

  async list(userId?: string): Promise<Session[]> {
    const rows = userId === undefined
      ? this.sql.exec('SELECT data FROM sessions')
      : this.sql.exec("SELECT data FROM sessions WHERE json_extract(data, '$.userId') = ?", userId);
    return rows.toArray().map(row => reviveSession(row.data));
  }
}
