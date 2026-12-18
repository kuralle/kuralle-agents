import {
  bindAgentVersion,
  NamedRegistry,
  VersionedRegistry,
  createArtifact,
} from '../../../packages/deployment/dist/index.js';
import { artifactInput } from '../../../packages/deployment/test/fixtures.ts';
import { mcpTools } from '../../../packages/mcp/dist/index.js';
import { startStubMcpServer } from '../../../packages/mcp/test/helpers/stub-server.ts';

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
