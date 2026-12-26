import type { LanguageModelV4GenerateResult, LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { Pool } from 'pg';
import { createMockApi } from '../src/mock-systems/api.js';
import { createMockState, type MockSystems } from '../src/mock-systems/state.js';
import { createApiClient } from '../src/platform/api-client.js';
import type { AppModule } from '../src/platform/app.js';
import { openDatabase } from '../src/platform/database.js';
import { createService, type Service } from '../src/platform/service.js';

const SERVICE_TOKEN = 'test-service-token-0123456789abcdef';
const SYSTEMS_TOKEN = 'systems';
const SERVER_URL = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/postgres';

/** One model step: the words it writes, the tools it calls, or an error in place of an answer. */
export type Step = string | { tool: string; input?: object }[] | Error;

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

/** Plays the given steps in order. Structured requests, such as output checks, get the emptiest valid answer. */
export function scriptedModel(steps: Step[]) {
  const remaining = [...steps];
  let calls = 0;
  return new MockLanguageModelV4({
    doGenerate: async (options): Promise<LanguageModelV4GenerateResult> => {
      const schema = options.responseFormat?.type === 'json' ? options.responseFormat.schema : undefined;
      return {
        content: [{ type: 'text', text: JSON.stringify(emptiest(schema)) }],
        finishReason: { unified: 'stop', raw: undefined },
        usage,
        warnings: [],
      };
    },
    doStream: async () => {
      const step = remaining.shift();
      if (step === undefined) throw new Error('The script has no more steps.');
      if (step instanceof Error) throw step;
      const parts: LanguageModelV4StreamPart[] =
        typeof step === 'string'
          ? [
              { type: 'text-start', id: 't' },
              { type: 'text-delta', id: 't', delta: step },
              { type: 'text-end', id: 't' },
            ]
          : step.map(({ tool, input = {} }) => ({
              type: 'tool-call',
              toolCallId: `call-${(calls += 1)}`,
              toolName: tool,
              input: JSON.stringify(input),
            }));
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'stream-start', warnings: [] },
            ...parts,
            { type: 'finish', usage, finishReason: { unified: typeof step === 'string' ? 'stop' : 'tool-calls', raw: undefined } },
          ],
        }),
      };
    },
  });
}

function emptiest(schema: any): unknown {
  if (schema?.anyOf) return schema.anyOf.some((option: any) => option.type === 'null') ? null : emptiest(schema.anyOf[0]);
  if (Array.isArray(schema?.type)) return schema.type.includes('null') ? null : emptiest({ ...schema, type: schema.type[0] });
  if (schema?.enum) return schema.enum[0];
  switch (schema?.type) {
    case 'object':
      return Object.fromEntries(Object.entries(schema.properties ?? {}).map(([key, value]) => [key, emptiest(value)]));
    case 'array':
      return [];
    case 'boolean':
      return false;
    case 'number':
    case 'integer':
      return 0;
    default:
      return '';
  }
}

export interface Harness {
  service: Service;
  systems: MockSystems;
  database: Pool;
  /** Requests that reached the lender's systems, as "METHOD /path". */
  requests: string[];
  gateway: { failures: number };
  clock: { now: Date };
  call(method: 'GET' | 'POST', path: string, body?: object, token?: string): Promise<{ status: number; body: any }>;
  close(): Promise<void>;
}

/** The whole service over a real database, with the lender's systems and the model replaced. */
export async function startHarness(module: AppModule, steps: Step[], now = new Date()): Promise<Harness> {
  const name = `t_${crypto.randomUUID().split('-').join('')}`;
  const admin = new Pool({ connectionString: SERVER_URL, max: 1 });
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(SERVER_URL);
  url.pathname = `/${name}`;
  const database = await openDatabase(url.href);

  const clock = { now };
  const systems = createMockState(now);
  const mock = createMockApi(systems, SYSTEMS_TOKEN);
  const requests: string[] = [];
  const gateway = { failures: 0 };
  const api = createApiClient({
    baseUrl: 'http://systems.test',
    token: SYSTEMS_TOKEN,
    fetch: async (input, init) => {
      const { pathname } = new URL(input as string);
      requests.push(`${init?.method ?? 'GET'} ${pathname}`);
      if (pathname === '/messages' && gateway.failures > 0) {
        gateway.failures -= 1;
        return new Response('rejected', { status: 400 });
      }
      return mock.request(input as string, init);
    },
  });
  const service = await createService({
    module,
    database,
    model: scriptedModel(steps),
    api,
    serviceToken: SERVICE_TOKEN,
    now: () => clock.now,
  });

  return {
    service,
    systems,
    database,
    requests,
    gateway,
    clock,
    async call(method, path, body, token = SERVICE_TOKEN) {
      const response = await service.http.request(path, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        ...(body && { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      return { status: response.status, body: response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text };
    },
    async close() {
      await service.stop();
      await database.end();
      await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
      await admin.end();
    },
  };
}

/** An instant at a local time in India on a fixed Monday. */
export function inIndia(hour: number, minute = 0): Date {
  return new Date(Date.UTC(2027, 0, 4, hour, minute) - 330 * 60_000);
}
