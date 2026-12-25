import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createOpenAI } from '@ai-sdk/openai';
import { config as loadEnv } from 'dotenv';
import { Hono, type Context } from 'hono';
import type { LanguageModel } from 'ai';
import { z } from 'zod';
import type { LendingBackend } from './backend.js';
import { proposeGuidance } from './learning.js';
import { OutreachService } from './service.js';
import { SqliteLendingBackend } from './sqlite.js';
import { HttpError, type Clock } from './types.js';

const messageBody = z.object({ text: z.string().trim().min(1).max(4000), messageId: z.string().min(1).max(200) });
const paymentBody = z.object({
  loanId: z.string().min(1),
  amountPaise: z.number().int().positive(),
  reference: z.string().trim().min(1).max(80),
});
const reviewBody = z.object({ reviewer: z.string().trim().min(1).max(120) });

export function createLendingApp(input: {
  service: OutreachService;
  backend: LendingBackend;
  token: string;
  model: LanguageModel;
  clock: Clock;
}) {
  const { service, backend, model, clock } = input;
  const app = new Hono();
  const dashboard = readFileSync(resolve(import.meta.dir, '../public/index.html'), 'utf8');
  const expected = digest(`Bearer ${input.token}`);

  app.onError((error, c) => {
    if (error instanceof HttpError) return c.json({ error: error.message }, error.status);
    console.error(error);
    return c.json({ error: 'Something went wrong. Try again.' }, 500);
  });

  app.get('/healthz', (c) => c.json({ ok: true }));
  app.get('/', (c) => c.html(dashboard));

  app.use('/api/*', async (c, next) => {
    if (!timingSafeEqual(digest(c.req.header('Authorization') ?? ''), expected)) {
      return c.json({ error: 'unauthorized' }, 401);
    }
    await next();
  });

  app.post('/api/outreach/run', async (c) => c.json({ results: await service.startDueOutreach() }));

  app.post('/api/conversations/:id/messages', async (c) => {
    const body = await readBody(c, messageBody);
    return c.json(await service.receiveMessage({ conversationId: c.req.param('id'), ...body }));
  });

  app.get('/api/conversations', async (c) => {
    const names = new Map((await backend.listCustomers()).map((customer) => [customer.id, customer.name]));
    const conversations = (await backend.listConversations()).map((conversation) => ({
      ...conversation,
      customerName: names.get(conversation.customerId) ?? conversation.customerId,
    }));
    return c.json({ conversations });
  });

  app.get('/api/conversations/:id', async (c) => {
    const conversation = await backend.getConversation(c.req.param('id'));
    if (!conversation) throw new HttpError(404, 'Conversation not found.');
    const customer = await backend.getCustomer(conversation.customerId);
    return c.json({
      conversation,
      customer: customer ? { id: customer.id, name: customer.name, phone: customer.phone } : null,
      messages: await backend.listMessages(conversation.id),
      toolActions: (await backend.listToolActions(conversation.id)).map((action) => ({
        messageId: action.messageId,
        toolName: action.toolName,
        args: JSON.parse(action.argsJson),
        result: JSON.parse(action.resultJson),
        createdAt: action.createdAt,
      })),
      cases: await backend.listCases(conversation.id),
    });
  });

  app.get('/api/analytics', async (c) => c.json(await backend.computeAnalytics()));

  app.post('/api/payments', async (c) => {
    const body = await readBody(c, paymentBody);
    return c.json(await backend.recordLenderPayment({ ...body, paidAt: clock().toISOString() }));
  });

  app.get('/api/guidance', async (c) => c.json({ notes: await backend.listGuidance() }));
  app.post('/api/guidance/propose', async (c) =>
    c.json({ notes: await proposeGuidance({ backend, model, clock }) }),
  );
  for (const [action, status] of [['approve', 'approved'], ['reject', 'rejected']] as const) {
    app.post(`/api/guidance/:id/${action}`, async (c) => {
      const { reviewer } = await readBody(c, reviewBody);
      const note = await backend.resolveGuidance({
        id: c.req.param('id'),
        status,
        reviewer,
        resolvedAt: clock().toISOString(),
      });
      return c.json({ note });
    });
  }

  return app;
}

/** Equal-length digests, so the comparison does not reveal the token's length. */
function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

async function readBody<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  const parsed = schema.safeParse(await c.req.json().catch(() => undefined));
  if (parsed.success) return parsed.data;
  const problems = parsed.error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`);
  throw new HttpError(400, problems.join('; '));
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

/** The real time, or time running on from a chosen moment so the demo works at any hour. */
function clockFrom(startTime: string | undefined): Clock {
  if (!startTime) return () => new Date();
  const offset = new Date(startTime).getTime() - Date.now();
  if (Number.isNaN(offset)) throw new Error('LENDING_START_TIME must be a date such as 2027-01-15T10:00:00+05:30');
  return () => new Date(Date.now() + offset);
}

if (import.meta.main) {
  loadEnv({ path: resolve(process.cwd(), '.env'), quiet: true });
  loadEnv({ path: resolve(import.meta.dir, '../../../..', '.env'), quiet: true });

  const token = requiredEnv('LENDING_API_TOKEN');
  const model = createOpenAI({ apiKey: requiredEnv('OPENAI_API_KEY') })(
    process.env.OPENAI_MODEL?.trim() || 'gpt-4.1-mini',
  );
  const clock = clockFrom(process.env.LENDING_START_TIME?.trim());
  const databasePath = resolve(
    process.env.LENDING_DATABASE_PATH?.trim() || resolve(import.meta.dir, '../data/lending.sqlite'),
  );
  const backend = new SqliteLendingBackend(databasePath, clock);
  const service = new OutreachService({ backend, model, clock });
  const app = createLendingApp({ service, backend, token, model, clock });
  const port = Number(process.env.PORT) || 8787;
  Bun.serve({ port, idleTimeout: 255, fetch: app.fetch });
  console.log(`Sahaj Finance outreach on http://127.0.0.1:${port}`);
}
