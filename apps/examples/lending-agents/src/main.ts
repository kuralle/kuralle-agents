import { serve } from '@hono/node-server';
import { apps } from './apps/index.js';
import { createApiClient } from './platform/api-client.js';
import { openDatabase } from './platform/database.js';
import { readEnv } from './platform/env.js';
import { createAgentModel } from './platform/models.js';
import { createService } from './platform/service.js';

const env = readEnv();
const database = await openDatabase(env.DATABASE_URL);
const service = await createService({
  module: apps[env.APP],
  database,
  model: createAgentModel(env.OPENAI_API_KEY),
  api: createApiClient({ baseUrl: env.SYSTEMS_API_URL, token: env.SYSTEMS_API_TOKEN }),
  serviceToken: env.SERVICE_TOKEN,
});

const server = env.ROLE === 'worker' ? undefined : serve({ fetch: service.http.fetch, port: env.PORT });
const worker = env.ROLE === 'web' ? undefined : service.startWorker();
console.log(JSON.stringify({ event: 'started', app: env.APP, role: env.ROLE, port: server ? env.PORT : null }));

async function shutDown(): Promise<void> {
  // New requests stop first. Turns in progress finish before the database closes.
  await Promise.all([
    new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())),
    worker?.stop(),
  ]);
  await service.stop();
  await database.end();
}
process.once('SIGTERM', shutDown);
process.once('SIGINT', shutDown);
