import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  createRuntime,
  MemoryStore,
  MemoryTraceStore,
  type AgentConfig,
  type Runtime,
  type SessionStore,
  type TraceStore,
} from '@kuralle-agents/core';
import type { AgentRuntime, BuildRuntime } from './agentRuntime.js';
import { localExtractedValueStore } from './agentMemory.js';
import { buildDemoRuntime } from './demoAgent.js';
import { fileSessionStore } from './fileStore.js';
import { fileSessionEventLog } from './fileEventLog.js';
import { fileTraceStore } from './fileTraceStore.js';
import { readAgentRunState } from './runState.js';
import { resolveCliModel } from './resolveModel.js';
import { newSessionId } from './sessionId.js';

export interface LoaderOptions {
  modelFlag?: string;
}

type ResolvedExport =
  | { kind: 'runtime'; value: Runtime }
  | { kind: 'agent'; value: AgentConfig }
  | { kind: 'factory'; value: BuildRuntimeFactory };

type BuildRuntimeFactory = (
  sessionId?: string,
  store?: SessionStore,
  traceStore?: TraceStore,
  eventLog?: import('@kuralle-agents/core').SessionEventLog,
) => AgentRuntime | Runtime | Promise<AgentRuntime | Runtime>;

const NAMED_KEYS = ['runtime', 'agent', 'buildRuntime', 'build'] as const;

function isRuntime(value: unknown): value is Runtime {
  return typeof value === 'object' && value !== null && typeof (value as Runtime).run === 'function';
}

function isAgentConfig(value: unknown): value is AgentConfig {
  return (
    typeof value === 'object'
    && value !== null
    && typeof (value as AgentConfig).id === 'string'
    && 'instructions' in value
    && !isRuntime(value)
  );
}

function isAgentRuntime(value: unknown): value is AgentRuntime {
  return (
    typeof value === 'object'
    && value !== null
    && 'runtime' in value
    && 'readState' in value
    && isRuntime((value as AgentRuntime).runtime)
  );
}

function classifyExport(value: unknown): ResolvedExport | undefined {
  if (isRuntime(value)) return { kind: 'runtime', value };
  if (isAgentConfig(value)) return { kind: 'agent', value };
  if (typeof value === 'function') return { kind: 'factory', value: value as BuildRuntimeFactory };
  return undefined;
}

function resolveModuleExport(mod: Record<string, unknown>): ResolvedExport | undefined {
  const candidates: unknown[] = [];
  if ('default' in mod) candidates.push(mod.default);
  for (const key of NAMED_KEYS) {
    if (key in mod) candidates.push(mod[key]);
  }
  for (const candidate of candidates) {
    const resolved = classifyExport(candidate);
    if (resolved) return resolved;
  }
  return undefined;
}

function defaultStores(
  sessionId: string | undefined,
  store?: SessionStore,
  traceStore?: TraceStore,
): {
  sessionStore: SessionStore;
  traceStore: TraceStore;
  eventLog?: import('@kuralle-agents/core').SessionEventLog;
  fileBacked: boolean;
} {
  if (store) {
    return {
      sessionStore: store,
      traceStore: traceStore ?? new MemoryTraceStore(),
      fileBacked: false,
    };
  }
  // sim: buildRuntime() with no args → file-backed session store
  if (sessionId === undefined) {
    const path = join(process.cwd(), 'runs/tui-sessions.json');
    const base = path.replace(/\.json$/, '');
    return {
      sessionStore: fileSessionStore(path),
      traceStore: traceStore ?? fileTraceStore(`${base}.traces.jsonl`),
      eventLog: fileSessionEventLog(`${base}.events.jsonl`),
      fileBacked: true,
    };
  }
  // chat one-shot: sessionId only → in-memory
  return {
    sessionStore: new MemoryStore(),
    traceStore: traceStore ?? new MemoryTraceStore(),
    fileBacked: false,
  };
}

type MutableHarnessConfig = { config: { eventLog?: import('@kuralle-agents/core').SessionEventLog } };

/** Prefer the export's own log; otherwise attach the caller-supplied store before the turn runs. */
function wireRuntimeEventLog(
  runtime: Runtime,
  supplied?: import('@kuralle-agents/core').SessionEventLog,
): import('@kuralle-agents/core').SessionEventLog | undefined {
  const own = runtime.getEventLog?.();
  if (own) return own;
  if (!supplied) return undefined;
  (runtime as unknown as MutableHarnessConfig).config.eventLog = supplied;
  return supplied;
}

function assembleAgentRuntime(
  runtime: Runtime,
  sessionStore: SessionStore,
  sessionId: string,
  agentId: string,
): AgentRuntime {
  return {
    runtime,
    store: sessionStore,
    sessionId,
    agentId,
    label: `agent: ${agentId}`,
    readState: () => readAgentRunState(runtime, sessionId),
  };
}

function buildFromAgent(
  agent: AgentConfig,
  options: LoaderOptions | undefined,
): BuildRuntime {
  return (sessionId?, store?, traceStore?, eventLog?) => {
    const sid = sessionId ?? newSessionId();
    const stores = defaultStores(sessionId, store, traceStore);
    const model = resolveCliModel(agent, options?.modelFlag);
    const runtime = createRuntime({
      agents: [agent],
      defaultAgentId: agent.id,
      sessionStore: stores.sessionStore,
      defaultModel: model,
      tracing: { store: stores.traceStore },
      eventLog: eventLog ?? stores.eventLog,
      extractedValueStore: localExtractedValueStore(),
    });
    return assembleAgentRuntime(runtime, stores.sessionStore, sid, agent.id);
  };
}

function buildFromRuntime(runtime: Runtime): BuildRuntime {
  return (sessionId?, store?, _traceStore?, eventLog?) => {
    const sid = sessionId ?? newSessionId();
    const sessionStore = store ?? runtime.getSessionStore();
    wireRuntimeEventLog(runtime, eventLog);
    return assembleAgentRuntime(runtime, sessionStore, sid, 'agent');
  };
}

function buildFromFactory(factory: BuildRuntimeFactory): BuildRuntime {
  return async (sessionId?, store?, traceStore?, eventLog?) => {
    const sid = sessionId ?? newSessionId();
    const stores = defaultStores(sessionId, store, traceStore);
    const result = await factory(sid, stores.sessionStore, stores.traceStore, eventLog ?? stores.eventLog);
    if (isAgentRuntime(result)) return result;
    if (isRuntime(result)) {
      wireRuntimeEventLog(result, eventLog ?? stores.eventLog);
      return assembleAgentRuntime(result, stores.sessionStore, sid, 'agent');
    }
    console.error('buildRuntime factory must return Runtime or AgentRuntime');
    process.exit(2);
  };
}

export async function resolveBuildRuntime(
  agentPath?: string,
  options?: LoaderOptions,
): Promise<BuildRuntime> {
  if (!agentPath) return buildFromFactory(buildDemoRuntime);

  const abs = resolve(agentPath);
  const mod = (await import(pathToFileURL(abs).href)) as Record<string, unknown>;
  const resolved = resolveModuleExport(mod);
  if (!resolved) {
    console.error(
      `Agent module must export a Runtime, AgentConfig (defineAgent), or buildRuntime factory: ${abs}`,
    );
    process.exit(2);
  }

  switch (resolved.kind) {
    case 'agent':
      return buildFromAgent(resolved.value, options);
    case 'runtime':
      return buildFromRuntime(resolved.value);
    case 'factory':
      return buildFromFactory(resolved.value);
  }
}
