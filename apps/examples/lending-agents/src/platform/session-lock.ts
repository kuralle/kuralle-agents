import { PostgresThreadExecutionCoordinator } from '@kuralle-agents/postgres-store';
import type { Pool } from 'pg';

/** Short, so a conversation is free again soon after a process dies. Renewed while its turn is running. */
const LOCK_TTL_MS = 15_000;
const RENEW_MS = 5_000;
const WAIT_MS = 30_000;
const RETRY_MS = 150;

export class ConversationBusyError extends Error {
  constructor() {
    super('Another message in this conversation is still being answered.');
    this.name = 'ConversationBusyError';
  }
}

export interface SessionLock {
  hold<T>(sessionId: string, work: () => Promise<T>): Promise<T>;
}

/** Kuralle runs one turn at a time per session inside a process. This extends that to all processes. */
export async function createSessionLock(database: Pool, appId: string): Promise<SessionLock> {
  const coordinator = new PostgresThreadExecutionCoordinator({ client: database });
  await coordinator.ready;
  return {
    async hold(sessionId, work) {
      const owner = { tenantId: appId, threadId: sessionId, ownerId: crypto.randomUUID(), ttlMs: LOCK_TTL_MS };
      const giveUpAt = Date.now() + WAIT_MS;
      let lease = await coordinator.acquire(owner);
      while (!lease) {
        if (Date.now() >= giveUpAt) throw new ConversationBusyError();
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
        lease = await coordinator.acquire(owner);
      }
      const held = lease;
      const renewal = setInterval(() => {
        held.renew().catch((error) => {
          console.error(JSON.stringify({ event: 'lock_renewal_failed', sessionId, error: String(error) }));
        });
      }, RENEW_MS);
      try {
        return await work();
      } finally {
        clearInterval(renewal);
        await held.release();
      }
    },
  };
}
