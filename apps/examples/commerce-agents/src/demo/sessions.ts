// The host's session index: an unguessable session id bound to a principal at session start.
// Later requests carry only the id, and routes read the principal from the record. Provenance
// itself lives on the Kuralle session (see `shoppingState` / `merchantState`); this record
// holds identity and the app events the next turn hands the agent.

import type { Context, MiddlewareHandler } from 'hono';

export interface SessionRecord {
  sessionId: string;
  userId: string;
  createdAt: Date;
  pendingAppEvents: string[];
}

export class SessionIndex {
  private readonly records = new Map<string, SessionRecord>();

  start(userId: string): SessionRecord {
    const record: SessionRecord = { sessionId: crypto.randomUUID(), userId, createdAt: new Date(), pendingAppEvents: [] };
    this.records.set(record.sessionId, record);
    return record;
  }

  get(sessionId: string): SessionRecord | undefined {
    return this.records.get(sessionId);
  }

  reset(record: SessionRecord): void {
    this.records.delete(record.sessionId);
  }

  sessionsForUser(userId: string): SessionRecord[] {
    return [...this.records.values()].filter((r) => r.userId === userId);
  }

  /** Reads `X-Session-Id` and 401s when the session is unknown; `startPath` names the fix. */
  middleware(startPath: string): MiddlewareHandler<{ Variables: { record: SessionRecord } }> {
    return async (c, next) => {
      const sessionId = c.req.header('x-session-id');
      const record = sessionId ? this.records.get(sessionId) : undefined;
      if (!record) return c.json({ error: `Start a session first: POST ${startPath}` }, 401);
      c.set('record', record);
      await next();
    };
  }
}

export type SessionContext = Context<{ Variables: { record: SessionRecord } }>;

/** The app events queued for a session, drained into the turn's input. */
export function takeAppEvents(record: SessionRecord, heading: string): string {
  if (!record.pendingAppEvents.length) return '';
  const events = record.pendingAppEvents.splice(0);
  return `\n\n${heading}:\n${events.map((e) => `- ${e}`).join('\n')}`;
}
