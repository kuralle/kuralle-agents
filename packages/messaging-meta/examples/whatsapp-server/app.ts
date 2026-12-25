import { Hono } from 'hono';
import { z } from 'zod';
import type { LanguageModel } from 'ai';
import {
  createRuntime,
  defineAgent,
  defineProcedure,
  MemoryStore,
} from '@kuralle-agents/core';
import { createMessagingRouter, type WindowStore } from '@kuralle-agents/messaging';
import type { WhatsAppClient } from '@kuralle-agents/messaging-meta/whatsapp';
import {
  aiTemplateSelector,
  engagement,
  sessionConsentStore,
  sessionOwnershipStore,
  webPolicy,
  whatsappPolicy,
  withChoices,
  type TemplateSelector,
} from '@kuralle-agents/engagement';

const supportProcedure = defineProcedure<{ topic?: 'billing' | 'support' | 'agent'; issue?: string }>({
  id: 'support',
  description: 'WhatsApp support triage and billing intake.',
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

export type WhatsAppServerAppOptions = {
  whatsapp: WhatsAppClient;
  model: LanguageModel;
  wabaId: string;
  windowStore: WindowStore;
  selector?: TemplateSelector;
};

export function createWhatsAppServerApp(options: WhatsAppServerAppOptions): Hono {
  const { whatsapp, model, wabaId, windowStore } = options;
  const selector = options.selector ?? aiTemplateSelector(model);

  const supportAgent = defineAgent({
    id: 'support',
    name: 'Acme Support',
    model,
    instructions: `You are a helpful customer support agent for Acme Corp.
Be concise — WhatsApp messages should stay under 500 characters when possible.`,
    procedures: [supportProcedure],
    handoffs: ['human'],
  });

  const runtime = createRuntime({
    agents: [supportAgent],
    defaultAgentId: 'support',
    sessionStore: new MemoryStore(),
  });

  const sessionStore = runtime.getSessionStore();
  const consent = sessionConsentStore(sessionStore, { defaultOptedIn: true });
  const ownership = sessionOwnershipStore(sessionStore);

  const eng = engagement({
    policies: [
      whatsappPolicy({ client: whatsapp, selector, windowStore, wabaId }),
      webPolicy(),
    ],
    consent,
    ownership,
    windowStore,
  });

  const app = new Hono();

  const messagingRouter = createMessagingRouter({
    runtime,
    platforms: { whatsapp },
    ...eng.bridge,
    onStatus: async (status) => {
      console.log(`[status] ${status.messageId} -> ${status.status}`);
    },
    onError: (error, ctx) => {
      console.error(`[${ctx.platform}] Error:`, error.message);
    },
  });

  app.route('/messaging', messagingRouter);

  app.get('/health', (c) =>
    c.json({
      status: 'ok',
      platforms: ['whatsapp'],
      windowStore: process.env.REDIS_URL ? 'redis' : 'memory',
      engagement: eng.bridge.outbound?.map((m) => m.name),
      timestamp: new Date().toISOString(),
    }),
  );

  return app;
}
