import type { LanguageModel } from 'ai';
import type { Hono } from 'hono';
import type { Pool } from 'pg';
import type { ApiClient } from './api-client.js';
import type { AppModule } from './app.js';
import type { Clock } from './clock.js';
import { createConversationRecord } from './conversation-record.js';
import { createConversations } from './conversations.js';
import { createHttpApi } from './http.js';
import { createOutreachScheduler, createOutreachWorker, type OutreachWorker } from './outreach.js';
import { followActivePlaybook } from './playbook.js';
import { createAppRuntime, postgresStores } from './runtime.js';
import { createSessionLock } from './session-lock.js';
import { startWorker, type Worker } from './worker.js';

export interface Service {
  http: Hono;
  outreach: OutreachWorker;
  startWorker(): Worker;
  /** Waits for customer facts that are still being saved. Call it before closing the database. */
  stop(): Promise<void>;
}

/** Connects one application to its database, your systems and the model. */
export async function createService(options: {
  module: AppModule;
  database: Pool;
  model: LanguageModel;
  api: ApiClient;
  serviceToken: string;
  now?: Clock;
}): Promise<Service> {
  const { module, database, model, api, serviceToken, now = () => new Date() } = options;
  const playbook = await followActivePlaybook(database);
  const scheduleOutreach = createOutreachScheduler(database);
  const app = module.create({ model, api, now, scheduleOutreach, lessons: playbook.lessons });
  const runtime = createAppRuntime({ agent: app.agent, model, api, stores: await postgresStores(database) });
  const record = createConversationRecord(database);
  const lock = await createSessionLock(database, module.id);
  const conversations = createConversations({ runtime, app, lock, record, now });
  const outreach = createOutreachWorker({ database, module, app, conversations, api, now });

  return {
    http: createHttpApi({ module, database, conversations, record, scheduleOutreach, serviceToken, now }),
    outreach,
    startWorker: () => startWorker({ conversations, outreach }),
    async stop() {
      playbook.stop();
      await runtime.settled();
    },
  };
}
