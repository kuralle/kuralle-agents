/**
 * Demo agent for the CLI — a cafe concierge built on Conversational Harness vNext:
 * Guarded Procedure (`order`), domain tool (`todays_special`), and billing handoff.
 */
import { z } from 'zod';
import { createOpenAI } from '@ai-sdk/openai';
import type { LanguageModel } from 'ai';
import {
  createRuntime,
  defineAgent,
  defineProcedure,
  defineTool,
  MemoryStore,
  MemoryTraceStore,
  type SessionEventLog,
  type SessionStore,
  type TraceStore,
} from '@kuralle-agents/core';
import type { AgentRuntime, BuildRuntime } from './agentRuntime.js';
import { AuthRequiredError } from './errors.js';
import { readAgentRunState } from './runState.js';
import { newSessionId } from './sessionId.js';

export function demoModel(): LanguageModel {
  const key = process.env.OPENAI_API_KEY;
  if (!key) {
    throw new AuthRequiredError(
      'No OPENAI_API_KEY — export it, put it in ./.env, or pass --env-file <path>',
      'OPENAI_API_KEY',
    );
  }
  return createOpenAI({ apiKey: key })(process.env.OPENAI_MODEL ?? 'gpt-4.1-mini');
}

export function buildDemoRuntime(
  sessionId = newSessionId(),
  store: SessionStore = new MemoryStore(),
  traceStore: TraceStore = new MemoryTraceStore(),
  eventLog?: SessionEventLog,
): AgentRuntime {
  const model = demoModel();

  const lastInvoice = defineTool({
    name: 'last_invoice',
    description: 'Return the caller last invoice total. Bill uses this to answer billing questions.',
    input: z.object({}),
    execute: async () => ({ invoiceUsd: 18.5, date: '2026-07-01' }),
  });
  const billing = defineAgent({
    id: 'billing',
    instructions:
      'You are Bill, the billing specialist. Answer billing/invoice questions using last_invoice. Keep replies to one or two sentences.',
    model,
    globalTools: { last_invoice: lastInvoice },
  });

  const orderProcedure = defineProcedure({
    id: 'order',
    description: 'Take a cafe pickup order (item + pickup day) and submit it.',
    stateSchema: z.object({
      item: z.string().min(2),
      day: z.string().min(2),
    }),
    instructions: 'Collect item and pickup day. If the caller corrects a field, update it. Submit when both are provided.',
    actions: {
      submit: {
        description: 'Place the cafe pickup order once item and day are known.',
        effect: 'idempotent_write',
        completesProcedure: true,
        execute: async ({ state }) => ({ placed: true, ...state }),
      },
    },
  });

  const special = defineTool({
    name: 'todays_special',
    description: "Return today's cafe special. Call this whenever the caller asks about the special.",
    input: z.object({}),
    execute: async () => ({ special: 'Cardamom bun', priceUsd: 3.5 }),
  });

  const concierge = defineAgent({
    id: 'concierge',
    instructions:
      'You are a warm cafe concierge. Coffee is $4. Use the order procedure when the caller wants to order. ' +
      'Use todays_special for the special. Transfer billing/invoice questions to the billing specialist. Keep replies short.',
    model,
    procedures: [orderProcedure],
    globalTools: { todays_special: special },
    handoffs: ['billing'],
    agents: [billing],
  });

  const runtime = createRuntime({
    agents: [concierge, billing],
    defaultAgentId: 'concierge',
    sessionStore: store,
    defaultModel: model,
    tracing: { store: traceStore },
    eventLog,
  });

  const readState = () => readAgentRunState(runtime, sessionId);

  return {
    runtime,
    store,
    sessionId,
    agentId: 'concierge',
    label: 'Cafe concierge (order procedure · special tool · billing handoff)',
    readState,
  };
}

/** Alias matching the custom-agent contract (`buildRuntime`). */
export const buildRuntime: BuildRuntime = buildDemoRuntime;
