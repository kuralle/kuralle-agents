import type { Pool } from 'pg';

export interface Feedback {
  id: string;
  customerId: string;
  /** `rating` is what the customer or a reviewer thought. `outcome` is what happened afterwards, such as a kept promise. */
  kind: 'rating' | 'outcome';
  value: string;
  comment?: string;
}

export async function saveFeedback(database: Pool, feedback: Feedback, at: Date): Promise<void> {
  await database.query(
    `INSERT INTO feedback (id, customer_id, kind, value, comment, at)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING`,
    [feedback.id, feedback.customerId, feedback.kind, feedback.value, feedback.comment ?? null, at],
  );
}
