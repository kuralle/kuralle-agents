import { setTimeout as sleep } from 'node:timers/promises';
import { AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { PiDriver } from '../../../packages/pi-driver/dist/index.js';
import {
  bindAgentVersion,
  NamedRegistry,
  VersionedRegistry,
  createArtifact,
} from '../../../packages/deployment/dist/index.js';
import { artifactInput } from '../../../packages/deployment/test/fixtures.ts';
import { mcpTools } from '../../../packages/mcp/dist/index.js';
import { startStubMcpServer } from '../../../packages/mcp/test/helpers/stub-server.ts';
import { answer } from './recorder.mjs';

export async function bind(model) {
  const artifact = await createArtifact(artifactInput());
  const createdAt = '2026-08-01T00:00:00.000Z';
  const models = new NamedRegistry();
  models.register(artifact.agent.model, model);
  const version = {
    id: 'v1',
    tenantId: 'fixture',
    agentEntityId: 'support',
    version: 1,
    artifact,
    createdBy: 'fixture',
    createdAt,
  };
  const runtime = {
    id: 'rt',
    artifactSchemaVersions: [1],
    runtimeApiVersion: '1.2.0',
    capabilities: [],
    createdAt,
  };
  const pin = {
    tenantId: 'fixture',
    threadId: 'fixture',
    agentEntityId: 'support',
    agentVersionId: version.id,
    artifactDigest: artifact.digest,
    runtimeRevisionId: runtime.id,
    releaseId: 'r1',
    branch: 'main',
    environment: 'test',
    configGeneration: 1,
    secretGeneration: 1,
    assignedAt: createdAt,
  };
  return bindAgentVersion({
    version,
    pin,
    runtime,
    bindings: { models, tools: new VersionedRegistry(), flows: new VersionedRegistry() },
  });
}

export async function mcp(handler) {
  const stub = startStubMcpServer({ tools: [{ name: 'lookup', description: 'Read code', handler }] });
  try {
    const toolset = await mcpTools([{ name: 'menu', type: 'streamable-http', url: stub.url }], {
      allowedHosts: ['127.0.0.1'],
    });
    return {
      tools: toolset.tools,
      close: async () => {
        try {
          await toolset.close();
        } finally {
          stub.close();
        }
      },
    };
  } catch (e) {
    stub.close();
    throw e;
  }
}

export function pi(r, config, withTool) {
  const model = {
    id: 'pi-fixture',
    api: 'test',
    provider: 'test',
    name: 'test',
    baseUrl: 'https://example.invalid',
    reasoning: false,
    input: ['text'],
    contextWindow: 100000,
    maxTokens: 1024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  let index = 0;
  return new PiDriver({
    model,
    streamFn: () => {
      const tool = withTool && index++ === 0;
      const stream = new AssistantMessageEventStream();
      const reason = tool ? 'toolUse' : 'stop';
      const message = {
        role: 'assistant',
        api: model.api,
        provider: model.provider,
        model: model.id,
        content: [],
        stopReason: reason,
        timestamp: Date.now(),
        usage: {
          input: 10,
          output: 3,
          totalTokens: 13,
          cacheRead: 0,
          cacheWrite: 0,
          cost: { ...model.cost, total: 0 },
        },
      };
      const part = tool
        ? { type: 'toolCall', id: crypto.randomUUID(), name: 'lookup', arguments: {} }
        : { type: 'text', text: answer };
      const partial = { ...message, content: [part] };
      const req = r.request('pi');
      void (async () => {
        if (config.model) await sleep(config.model);
        req();
        stream.push({ type: 'start', partial: message });
        if (tool) {
          stream.push({ type: 'toolcall_start', contentIndex: 0, partial: message });
          stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: part, partial });
        } else {
          stream.push({ type: 'text_start', contentIndex: 0, partial: message });
          stream.push({ type: 'text_delta', contentIndex: 0, delta: answer, partial });
          stream.push({ type: 'text_end', contentIndex: 0, content: answer, partial });
        }
        stream.push({ type: 'done', reason, message: partial });
      })();
      return stream;
    },
  });
}

import { Database } from 'bun:sqlite';
import { SqlRunStore } from '../../../packages/cf-agent/src/SqlRunStore.ts';
export function sqliteJournal() {
  const db = new Database(':memory:');
  db.run('PRAGMA foreign_keys = ON');
  let queries = 0;
  const runStore = new SqlRunStore((parts, ...values) => {
    queries++;
    return db.query(parts.join('?')).all(...values);
  });
  queries = 0;
  return { runStore, queries: () => queries, close: () => db.close() };
}
