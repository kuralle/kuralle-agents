import { createJudge } from '@kuralle-agents/core';
import type { LanguageModel } from 'ai';
import type { Pool } from 'pg';
import { TOOL_NOTE } from '../evals/dimensions.js';
import type { AppModule } from '../platform/app.js';

const BATCH = 20;
const AT_ONCE = 5;

interface QuietConversation {
  customer_id: string;
  after_id: string;
  through_id: string;
}

/** Scores conversations that have gone quiet, with the same dimensions the evaluations use. */
export async function reviewConversations(options: {
  database: Pool;
  module: AppModule;
  judgeModel: LanguageModel;
  /** A conversation is reviewed once nobody has written for this long. */
  quietMinutes: number;
  now?: Date;
}): Promise<number> {
  const { database, module, judgeModel, quietMinutes, now = new Date() } = options;
  const quiet = await database.query<QuietConversation>(
    `SELECT m.customer_id, coalesce(r.through_id, 0) AS after_id, max(m.id) AS through_id
     FROM conversation_messages m
     LEFT JOIN (SELECT customer_id, max(through_message_id) AS through_id FROM conversation_reviews GROUP BY customer_id) r
       USING (customer_id)
     WHERE m.id > coalesce(r.through_id, 0)
     GROUP BY m.customer_id, r.through_id
     HAVING max(m.at) <= $1::timestamptz - make_interval(mins => $2) AND bool_or(m.direction = 'inbound') AND bool_or(m.direction = 'outbound')
     ORDER BY max(m.at) LIMIT $3`,
    [now, quietMinutes, BATCH],
  );

  const judge = createJudge({
    model: judgeModel,
    dimensions: module.evaluation.dimensions,
    instructions: [
      module.evaluation.rules,
      TOOL_NOTE,
      'This is a real conversation. You see which tools were called but not what they returned, so mark truthfulness down only when the transcript contradicts itself or claims an action for which no tool was called.',
    ].join('\n'),
  });

  async function review(conversation: QuietConversation): Promise<void> {
    const { customer_id: customerId, after_id: after, through_id: through } = conversation;
    const messages = await database.query<{ direction: string; text: string; tools: string[] }>(
      // What the customer wrote after the agent's last reply was answered by a person, so it is left out.
      `SELECT direction, text, tools FROM conversation_messages
       WHERE customer_id = $1 AND id > $2 AND id <= (
         SELECT max(id) FROM conversation_messages WHERE customer_id = $1 AND id <= $3 AND direction = 'outbound'
       ) ORDER BY id`,
      [customerId, after, through],
    );
    const transcript = messages.rows.map(({ direction, text }) => ({
      role: direction === 'inbound' ? ('user' as const) : ('assistant' as const),
      content: text,
    }));
    const verdict = await judge.judge(
      {
        transcript,
        turns: transcript.filter(({ role }) => role === 'user').length,
        endedBy: 'goal-met',
        sessionId: customerId,
        toolsCalled: messages.rows.flatMap(({ tools }) => tools),
        escalated: false,
      },
      { profile: 'A real customer.', goal: module.evaluation.goal },
    );
    await database.query(
      `INSERT INTO conversation_reviews (customer_id, through_message_id, overall, scores, summary, at)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (customer_id, through_message_id) DO NOTHING`,
      [customerId, through, verdict.overall, verdict.scores, verdict.summary, now],
    );
  }

  for (let start = 0; start < quiet.rows.length; start += AT_ONCE) {
    await Promise.all(quiet.rows.slice(start, start + AT_ONCE).map(review));
  }
  return quiet.rows.length;
}
