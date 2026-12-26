import {
  createRuntime,
  defineExtractor,
  InMemoryExtractedValueStore,
  MemoryStore,
  type AgentConfig,
  type ExtractedValueStore,
  type HarnessConfig,
  type Runtime,
  type SessionStore,
} from '@kuralle-agents/core';
import {
  awaitStoresReady,
  PostgresExtractedValueStore,
  PostgresRunStore,
  PostgresSessionStore,
  PostgresTraceStore,
} from '@kuralle-agents/postgres-store';
import type { LanguageModel } from 'ai';
import type { Pool } from 'pg';
import { z } from 'zod';
import type { ApiClient } from './api-client.js';

const TRACE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Where conversations and customer facts live. Both stores are required because
 * Kuralle otherwise keeps them in memory, and a restart would lose them.
 */
export interface Stores extends Pick<HarnessConfig, 'runStore' | 'tracing'> {
  sessionStore: SessionStore;
  extractedValueStore: ExtractedValueStore;
}

/** Stores that end with the process, for evaluations and tests. */
export function memoryStores(): Stores {
  return { sessionStore: new MemoryStore(), extractedValueStore: new InMemoryExtractedValueStore() };
}

/** Waits for the tables, so a database problem stops the process at startup and not in a customer's first turn. */
export async function postgresStores(database: Pool): Promise<Stores> {
  const sessionStore = new PostgresSessionStore({ client: database });
  const runStore = new PostgresRunStore({ client: database });
  const extractedValueStore = new PostgresExtractedValueStore({ client: database });
  const traceStore = new PostgresTraceStore({ client: database, retentionMs: TRACE_RETENTION_MS });
  await awaitStoresReady(sessionStore, runStore, extractedValueStore, traceStore);
  return { sessionStore, runStore, extractedValueStore, tracing: { store: traceStore } };
}

export function createAppRuntime(options: {
  agent: AgentConfig;
  model: LanguageModel;
  api: ApiClient;
  stores: Stores;
}): Runtime {
  const { agent, model, api, stores } = options;
  return createRuntime({
    ...stores,
    agents: [agent],
    defaultAgentId: agent.id,
    defaultModel: model,
    compaction: { triggerTokens: 12_000, keepRecentMessages: 16 },
    escalation: {
      recentMessageCount: 12,
      handoffMessage: 'A colleague will continue with you here. / आगे हमारे सहकर्मी यहीं आपसे बात करेंगे।',
      handler: async (request) => {
        const send = api.post(
          '/handoffs',
          {
            customerId: request.sessionId,
            reason: request.reason,
            summary: request.summary ?? '',
            recentMessages: request.recentMessages,
          },
          `handoff:${request.sessionId}:${request.at}`,
          z.object({ handoffId: z.string() }),
        );
        // The customer has been told that a person will continue, so a lost handoff needs an alert.
        send.catch((error) => {
          console.error(JSON.stringify({ event: 'handoff_failed', customerId: request.sessionId, error: String(error) }));
        });
        return { status: 'queued', queueId: (await send).handoffId };
      },
    },
  });
}

/** What the agent remembers about one customer. Kuralle loads it into later conversations. */
export const customerMemory: AgentConfig['memory'] = {
  preload: { enabled: true, tokenBudget: 300 },
  extraction: { trigger: { tokens: 600 } },
  extract: [
    defineExtractor({
      name: 'Facts',
      scope: 'user',
      schema: z.object({ facts: z.array(z.string().max(200)).max(12) }),
      instructions: [
        'Keep a short list of lasting facts that make the next conversation easier for this customer.',
        'Useful: how they like to be addressed, language and script, when they are usually free, how they prefer to pay, circumstances they chose to share that affect timing.',
        'Leave out amounts, balances, dates due and promises, because the business systems hold the current values.',
        'Leave out health details, account numbers and anything about other people.',
      ].join('\n'),
    }),
  ],
};
