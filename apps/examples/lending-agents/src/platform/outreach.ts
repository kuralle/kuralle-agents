import type { Pool } from 'pg';
import { z } from 'zod';
import type { ApiClient } from './api-client.js';
import type { App, AppModule } from './app.js';
import { localTime, type Clock } from './clock.js';
import { decideContact } from './contact-policy.js';
import type { Conversations } from './conversations.js';

const LEASE_SECONDS = 180;
const MAX_ATTEMPTS = 5;

export interface OutreachMessage {
  /** Names the business event, so the same event schedules one message however often it is sent. */
  id: string;
  reason: string;
  details?: Record<string, unknown>;
  runAt: Date;
  requestedByCustomer?: boolean;
}

export interface OutreachPlan {
  customerId: string;
  /** What the messages are about. A new plan replaces what is still waiting on the same topic. */
  topic: string;
  messages: OutreachMessage[];
}

export type ScheduleOutreach = (plan: OutreachPlan) => Promise<void>;

interface OutreachRow {
  id: string;
  customer_id: string;
  reason: string;
  details: Record<string, unknown>;
  requested_by_customer: boolean;
  status: 'scheduled' | 'composed';
  text: string | null;
  attempts: number;
}

export function createOutreachScheduler(database: Pool): ScheduleOutreach {
  return async ({ customerId, topic, messages }) => {
    const client = await database.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE outreach SET status = 'skipped', outcome = 'replaced'
         WHERE customer_id = $1 AND topic = $2 AND status = 'scheduled' AND id <> ALL ($3)`,
        [customerId, topic, messages.map(({ id }) => id)],
      );
      for (const { id, reason, details = {}, runAt, requestedByCustomer = false } of messages) {
        // A message that was replaced can come back when the customer returns to their first choice.
        await client.query(
          `INSERT INTO outreach (id, customer_id, topic, reason, details, run_at, requested_by_customer)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (id) DO UPDATE SET status = 'scheduled', outcome = NULL
           WHERE outreach.status = 'skipped' AND outreach.outcome = 'replaced'`,
          [id, customerId, topic, reason, details, runAt, requestedByCustomer],
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  };
}

export interface OutreachWorker {
  /** Handles one due message. Returns false when nothing is due. */
  runNext(): Promise<boolean>;
}

/**
 * Sends the messages the business starts.
 *
 * Writing the message and delivering it are separate steps. Once written, the text is stored, so a
 * failed delivery is retried with the same text and the same key and the customer sees it once.
 */
export function createOutreachWorker(options: {
  database: Pool;
  module: AppModule;
  app: App;
  conversations: Conversations;
  api: ApiClient;
  now: Clock;
}): OutreachWorker {
  const { database, module, app, conversations, api, now } = options;

  async function claim(): Promise<OutreachRow | undefined> {
    const claimed = await database.query<OutreachRow>(
      `UPDATE outreach SET attempts = attempts + 1, leased_until = $1::timestamptz + make_interval(secs => $2)
       WHERE id = (
         SELECT id FROM outreach
         WHERE status IN ('scheduled', 'composed') AND run_at <= $1
           AND (leased_until IS NULL OR leased_until <= $1)
         ORDER BY run_at FOR UPDATE SKIP LOCKED LIMIT 1
       )
       RETURNING id, customer_id, reason, details, requested_by_customer, status, text, attempts`,
      [now(), LEASE_SECONDS],
    );
    return claimed.rows[0];
  }

  async function skip(row: OutreachRow, outcome: string): Promise<void> {
    await database.query(`UPDATE outreach SET status = 'skipped', outcome = $2 WHERE id = $1`, [row.id, outcome]);
  }

  async function postpone(row: OutreachRow, until: Date): Promise<void> {
    await database.query(
      `UPDATE outreach SET run_at = $2, leased_until = NULL, attempts = attempts - 1 WHERE id = $1`,
      [row.id, until],
    );
  }

  async function sentToday(customerId: string, timeZone: string): Promise<number> {
    const sent = await database.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM outreach
       WHERE customer_id = $1 AND status = 'delivered' AND (delivered_at AT TIME ZONE $2)::date = $3::date`,
      [customerId, timeZone, localTime(now(), timeZone).date],
    );
    return sent.rows[0]?.count ?? 0;
  }

  async function compose(row: OutreachRow): Promise<string | undefined> {
    const brief = module.outreachBriefs[row.reason];
    if (!brief) throw new Error(`Unknown outreach reason: ${row.reason}`);
    const turn = await conversations.start({
      customerId: row.customer_id,
      key: row.id,
      reason: brief,
      details: row.details,
    });
    if (!turn.text) return undefined;
    await database.query(`UPDATE outreach SET status = 'composed', text = $2 WHERE id = $1`, [row.id, turn.text]);
    return turn.text;
  }

  async function handle(row: OutreachRow): Promise<void> {
    const unneeded = await app.reasonToSkipOutreach(row.customer_id, row.reason);
    if (unneeded) return skip(row, unneeded);

    const { contact } = await app.loadCustomer(row.customer_id);
    const decision = decideContact({
      now: now(),
      rules: module.contactRules,
      preferences: contact,
      sentToday: await sentToday(row.customer_id, contact.timeZone),
      requestedByCustomer: row.requested_by_customer,
    });
    if (decision.action === 'skip') return skip(row, decision.reason);
    if (decision.action === 'wait') return postpone(row, decision.until);

    const text = row.text ?? (await compose(row));
    if (!text) return skip(row, 'conversation_with_human');
    // The gateway you already use for WhatsApp, SMS or in-app chat.
    const message = { customerId: row.customer_id, text, footer: module.footer };
    await api.post('/messages', message, row.id, z.object({ messageId: z.string() }));
    await database.query(`UPDATE outreach SET status = 'delivered', delivered_at = $2 WHERE id = $1`, [row.id, now()]);
  }

  return {
    async runNext() {
      const row = await claim();
      if (!row) return false;
      try {
        await handle(row);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(JSON.stringify({ event: 'outreach_failed', id: row.id, attempt: row.attempts, error: message }));
        // The lease stays in place, so the next attempt waits for it to run out.
        await database.query(
          `UPDATE outreach SET outcome = $2, status = CASE WHEN attempts >= $3 THEN 'failed' ELSE status END WHERE id = $1`,
          [row.id, message, MAX_ATTEMPTS],
        );
      }
      return true;
    },
  };
}
