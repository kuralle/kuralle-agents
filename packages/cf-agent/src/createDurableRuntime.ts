import { createRuntime, type HarnessConfig, type Runtime } from '@kuralle-agents/core';
import type { UIMessage } from 'ai';
import { BridgeSessionStore } from './BridgeSessionStore.js';
import { SqlExtractedValueStore } from './SqlExtractedValueStore.js';
import { SqlFlowDefinitionsStore } from './SqlFlowDefinitionsStore.js';
import { SqlRunStore } from './SqlRunStore.js';
import { SqlSessionEventLog } from './SqlSessionEventLog.js';
import type { SqlExecutor } from './types.js';

/** Bind one authenticated thread to DO SQLite. The host installs lifecycle capabilities. */
export async function createDurableRuntime(
  sql: SqlExecutor,
  sessionId: string,
  config: HarnessConfig,
  cfMessages?: UIMessage[],
): Promise<Runtime> {
  const runStore = config.runStore ?? new SqlRunStore(sql);
  const runtime = createRuntime({
    ...config,
    runStore,
    sessionStore: config.sessionStore ?? new BridgeSessionStore({
      sqlExecutor: sql, sessionId, defaultAgentId: config.defaultAgentId,
      ...(cfMessages ? { cfMessages } : { journal: runStore }),
    }),
    flowDefinitionsStore: config.flowDefinitionsStore ?? new SqlFlowDefinitionsStore(sql),
    eventLog: config.eventLog ?? new SqlSessionEventLog(sql),
    extractedValueStore: config.extractedValueStore ?? new SqlExtractedValueStore(sql),
  });
  await runtime.loadDynamicFlows({ agentId: config.defaultAgentId });
  return runtime;
}
