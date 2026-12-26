import { Hono, type Context } from 'hono';
import { bearerAuth } from 'hono/bearer-auth';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import type { Pool } from 'pg';
import { z } from 'zod';
import { ApiError } from './api-client.js';
import type { AppModule } from './app.js';
import type { Clock } from './clock.js';
import type { ConversationRecord } from './conversation-record.js';
import type { Conversations } from './conversations.js';
import { saveFeedback } from './feedback.js';
import type { ScheduleOutreach } from './outreach.js';
import { ConversationBusyError } from './session-lock.js';

const MAX_BODY_BYTES = 64 * 1024;

const id = z.string().min(1).max(200);
const messageBody = z.object({ messageId: id, text: z.string().trim().min(1).max(4000) });
const outreachBody = z.object({
  eventId: id,
  reason: z.string(),
  details: z.record(z.string(), z.unknown()).default({}),
  runAt: z.iso.datetime({ offset: true }).optional(),
});
const feedbackBody = z.object({
  feedbackId: id,
  kind: z.enum(['rating', 'outcome']),
  value: z.string().min(1).max(200),
  comment: z.string().max(2000).optional(),
});
const resumeBody = z.object({ resolution: z.string().min(1).max(2000) });

export function createHttpApi(options: {
  module: AppModule;
  database: Pool;
  conversations: Conversations;
  record: ConversationRecord;
  scheduleOutreach: ScheduleOutreach;
  serviceToken: string;
  now: Clock;
}): Hono {
  const { module, database, conversations, record, scheduleOutreach, serviceToken, now } = options;
  const http = new Hono();

  http.get('/health', async (c) => {
    await database.query('SELECT 1');
    return c.json({ status: 'ok', app: module.id });
  });

  const v1 = new Hono<{ Variables: object }>().basePath('/v1/conversations/:customerId');
  v1.use('*', bearerAuth({ token: serviceToken }));
  v1.use('*', bodyLimit({ maxSize: MAX_BODY_BYTES }));

  v1.post('/messages', async (c) => {
    const { messageId, text } = await body(c, messageBody);
    const turn = await conversations.reply({ customerId: customerIn(c), key: messageId, text });
    return c.json({ status: turn.status, reply: turn.text, footer: module.footer });
  });

  v1.get('/messages', async (c) => c.json({ messages: await record.list(customerIn(c)) }));

  v1.post('/outreach', async (c) => {
    const { eventId, reason, details, runAt } = await body(c, outreachBody);
    if (!Object.hasOwn(module.outreachBriefs, reason)) {
      throw new HTTPException(400, { message: `reason must be one of: ${Object.keys(module.outreachBriefs).join(', ')}` });
    }
    const customerId = customerIn(c);
    await scheduleOutreach({
      customerId,
      topic: reason,
      messages: [{ id: `event:${customerId}:${eventId}`, reason, details, runAt: runAt ? new Date(runAt) : now() }],
    });
    return c.json({ status: 'accepted' }, 202);
  });

  v1.post('/feedback', async (c) => {
    const { feedbackId, ...feedback } = await body(c, feedbackBody);
    await saveFeedback(database, { id: feedbackId, customerId: customerIn(c), ...feedback }, now());
    return c.json({ status: 'saved' }, 201);
  });

  v1.post('/resume', async (c) => {
    const { resolution } = await body(c, resumeBody);
    await conversations.resume({ customerId: customerIn(c), resolution });
    return c.json({ status: 'resumed' });
  });

  http.route('/', v1);

  http.onError((error, c) => {
    if (error instanceof HTTPException) {
      return error.res ?? c.json({ error: error.message }, error.status);
    }
    if (error instanceof ConversationBusyError) {
      c.header('retry-after', '2');
      return c.json({ error: error.message }, 409);
    }
    if (error instanceof ApiError && error.status === 404) return c.json({ error: 'Customer not found.' }, 404);
    console.error(JSON.stringify({ event: 'request_failed', path: c.req.path, error: error.stack ?? error.message }));
    return error instanceof ApiError
      ? c.json({ error: 'A connected system did not answer.' }, 502)
      : c.json({ error: 'Something went wrong.' }, 500);
  });
  return http;
}

function customerIn(c: Context): string {
  return id.parse(c.req.param('customerId'));
}

async function body<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  const parsed = schema.safeParse(await c.req.json().catch(() => undefined));
  if (!parsed.success) throw new HTTPException(400, { message: z.prettifyError(parsed.error) });
  return parsed.data;
}
