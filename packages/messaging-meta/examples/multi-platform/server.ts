/**
 * Multi-Platform Agent Example (WhatsApp + Instagram + Web)
 *
 * One Kuralle Runtime and one flow/agent set, with channel differences isolated in
 * `engagement({ policies: [whatsappPolicy, webPolicy, instagramPolicy] })`.
 *
 * - WhatsApp + Instagram: `createMessagingRouter` + Meta webhooks
 * - Web: `createKuralleChatRouter` (SSE) on the same runtime
 *
 * Live Meta/OpenAI calls require env vars (see README). Typecheck/build do not.
 *
 * Usage (from `packages/messaging-meta`):
 *   npx tsx examples/multi-platform/server.ts
 */

import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { serve } from '@hono/node-server';
import { z } from 'zod';
import { openai } from '@ai-sdk/openai';
import {
  createRuntime,
  defineAgent,
  defineProcedure,
  MemoryStore,
} from '@kuralle-agents/core';
import { createKuralleChatRouter } from '@kuralle-agents/hono-server';
import { createMessagingRouter, InMemoryWindowStore } from '@kuralle-agents/messaging';
import {
  engagement,
  sessionConsentStore,
  sessionOwnershipStore,
  webPolicy,
  whatsappPolicy,
  instagramPolicy,
  withChoices,
  aiTemplateSelector,
} from '@kuralle-agents/engagement';
import { createWhatsAppClient } from '@kuralle-agents/messaging-meta/whatsapp';
import { createInstagramClient } from '@kuralle-agents/messaging-meta/instagram';

function env(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `Missing ${name}. Set Meta/WhatsApp/Instagram tokens (see README) or run offline tests instead.`,
    );
  }
  return value;
}

const supportProcedure = defineProcedure<{ topic?: 'billing' | 'support' | 'agent'; issue?: string }>({
  id: 'support',
  description: 'Shared omnichannel support triage and billing intake.',
  stateSchema: z.object({
    topic: z.enum(['billing', 'support', 'agent']).optional(),
    issue: z.string().optional(),
  }),
  instructions: 'Identify the support topic and issue, then log the ticket or escalate to a human.',
  actions: {
    submit_ticket: {
      description: 'Log the support or billing ticket once topic and issue details are collected.',
      canRun: (s) => (s.topic && s.issue ? true : 'Need topic and issue'),
      effect: 'idempotent_write',
      execute: async ({ state }) => ({ logged: true, topic: state.topic, issue: state.issue }),
    },
  },
});

const supportAgent = defineAgent({
  id: 'support',
  name: 'Acme Support',
  model: openai('gpt-4o-mini'),
  instructions: `You are a helpful customer support agent for Acme Corp.
Be concise — messaging platforms have character limits.
Keep responses under 500 characters when possible.`,
  procedures: [supportProcedure],
  handoffs: ['human'],
});

const runtime = createRuntime({
  agents: [supportAgent],
  defaultAgentId: 'support',
  sessionStore: new MemoryStore(),
});

const whatsapp = createWhatsAppClient({
  accessToken: env('WHATSAPP_ACCESS_TOKEN'),
  appSecret: env('WHATSAPP_APP_SECRET'),
  phoneNumberId: env('WHATSAPP_PHONE_NUMBER_ID'),
  verifyToken: env('WHATSAPP_VERIFY_TOKEN'),
});

const instagram = createInstagramClient({
  accessToken: env('INSTAGRAM_ACCESS_TOKEN'),
  appSecret: env('INSTAGRAM_APP_SECRET'),
  igId: env('INSTAGRAM_ACCOUNT_ID'),
  verifyToken: env('INSTAGRAM_VERIFY_TOKEN'),
});

const windowStore = new InMemoryWindowStore();
const sessionStore = runtime.getSessionStore();
const consent = sessionConsentStore(sessionStore, { defaultOptedIn: true });
const ownership = sessionOwnershipStore(sessionStore);

const eng = engagement({
  policies: [
    whatsappPolicy({
      client: whatsapp,
      selector: aiTemplateSelector(openai('gpt-4o-mini')),
      windowStore,
      wabaId: env('WHATSAPP_WABA_ID'),
    }),
    webPolicy(),
    instagramPolicy({ client: instagram, windowStore }),
  ],
  consent,
  ownership,
  windowStore,
});

const app = new Hono();

app.use('/*', cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'OPTIONS'],
  allowHeaders: ['Content-Type'],
}));

const messagingRouter = createMessagingRouter({
  runtime,
  platforms: { whatsapp, instagram },
  ...eng.bridge,
  onStatus: async (status) => {
    console.log(`[status] ${status.messageId} -> ${status.status}`);
  },
  onError: (error, ctx) => {
    console.error(`[${ctx.platform}] Error:`, error.message);
  },
});

app.route('/messaging', messagingRouter);
app.route('/', createKuralleChatRouter({ runtime }));

app.get('/health', (c) => c.json({
  status: 'ok',
  platforms: ['whatsapp', 'instagram', 'web'],
  engagement: eng.bridge.outbound?.map((m) => m.name),
  timestamp: new Date().toISOString(),
}));

const port = parseInt(process.env.PORT ?? '3333', 10);

console.log(`
  Multi-platform agent (engagement layer) on port ${port}

  WhatsApp webhook:  http://localhost:${port}/messaging/whatsapp/webhook
  Instagram webhook: http://localhost:${port}/messaging/instagram/webhook
  Web chat (SSE):    http://localhost:${port}/api/chat/sse
  Health check:      http://localhost:${port}/health

  One runtime, one flow — policies handle per-channel window + interactive rendering.
`);

serve({ fetch: app.fetch, port });
