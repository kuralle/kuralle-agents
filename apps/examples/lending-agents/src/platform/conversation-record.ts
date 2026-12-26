import type { Pool } from 'pg';

export interface RecordedMessage {
  key: string;
  customerId: string;
  direction: 'inbound' | 'outbound';
  text: string;
  tools: string[];
  at: Date;
}

export interface ConversationRecord {
  /** A repeated key is ignored, so a retried request is recorded once. */
  add(message: RecordedMessage): Promise<void>;
  list(customerId: string): Promise<RecordedMessage[]>;
  /** The reply already given to the message with this key. */
  replyTo(customerId: string, key: string): Promise<Pick<RecordedMessage, 'text' | 'tools'> | undefined>;
}

/**
 * The complete, append-only record of what was said. Kuralle's session holds what the model needs,
 * which compaction shortens; this holds what an auditor or a grievance officer needs.
 */
export function createConversationRecord(database: Pool): ConversationRecord {
  return {
    async add({ key, customerId, direction, text, tools, at }) {
      await database.query(
        `INSERT INTO conversation_messages (message_key, customer_id, direction, text, tools, at)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (message_key) DO NOTHING`,
        [`${customerId}:${key}`, customerId, direction, text, tools, at],
      );
    },
    async replyTo(customerId, key) {
      const result = await database.query<Pick<RecordedMessage, 'text' | 'tools'>>(
        `SELECT text, tools FROM conversation_messages WHERE message_key = $1`,
        [`${customerId}:out:${key}`],
      );
      return result.rows[0];
    },
    async list(customerId) {
      const result = await database.query<RecordedMessage>(
        `SELECT message_key AS key, customer_id AS "customerId", direction, text, tools, at
         FROM conversation_messages WHERE customer_id = $1 ORDER BY id`,
        [customerId],
      );
      return result.rows;
    },
  };
}
