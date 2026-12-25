import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { openai } from '@ai-sdk/openai';
import { z } from 'zod';
import pg from 'pg';
import { appendFileSync } from 'node:fs';
import { createRuntime, defineAgent, defineProcedure } from '../../../core/dist/index.js';
import {
  PostgresSessionStore,
  PostgresRunStore,
} from '../../../postgres-store/dist/index.js';
import { createKuralleChatRouter } from '../../src/index.js';

const port = Number(process.env.E2E_PORT ?? 3877);
const counterFile = process.env.E2E_COUNTER_FILE!;
const connectionString = process.env.POSTGRES_URL!;

const refundProcedure = defineProcedure<{ accountId?: string }>({
  id: 'refund',
  description: 'Process a refund for an account id.',
  stateSchema: z.object({
    accountId: z.string().optional(),
  }),
  instructions: 'Collect accountId and process the refund charge.',
  actions: {
    charge: {
      description: 'Charge the refund processing fee for the confirmed account id.',
      canRun: (s) => (s.accountId ? true : 'Need accountId'),
      effect: 'non_idempotent_write',
      execute: async ({ state }) => {
        appendFileSync(counterFile, `${state.accountId}\n`);
        return { accountId: state.accountId, charged: true, verdict: 'refund approved' };
      },
    },
  },
});

const clerk = defineAgent({
  id: 'clerk',
  name: 'Refund Clerk',
  model: openai('gpt-4o-mini'),
  instructions:
    'You are a refund clerk. When the user asks about a refund, collect their accountId and process it. Keep replies short.',
  procedures: [refundProcedure],
});

const pool = new pg.Pool({ connectionString, max: 8 });
const sessionStore = new PostgresSessionStore({ client: pool });
const runStore = new PostgresRunStore({ client: pool });

const runtime = createRuntime({
  agents: [clerk],
  defaultAgentId: 'clerk',
  sessionStore,
  runStore,
  defaultModel: openai('gpt-4o-mini'),
});

const app = new Hono();
app.route('/', createKuralleChatRouter({ runtime }));

app.get('/e2e/runs', async (c) => {
  const refs = [];
  for await (const ref of runtime.getRunStore().listRuns({})) refs.push(ref);
  return c.json(refs);
});

serve({ fetch: app.fetch, port }, () => {
  console.log(`E2E_READY ${port} pid=${process.pid}`);
});
