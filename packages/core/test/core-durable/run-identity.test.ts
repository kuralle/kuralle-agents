import { describe, expect, it } from 'bun:test';
import { defineAgent } from '../../src/types/agentConfig.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { SessionRunStore } from '../../src/runtime/durable/SessionRunStore.js';
import { mintRunId, openRun } from '../../src/runtime/openRun.js';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { RunNotFoundError } from '../../src/runtime/durable/RunStore.js';
import { runKind } from '../../src/runtime/durable/types.js';
import { makeRunState, makeTestSession, stubModel } from './helpers.js';

const defaultAgentId = 'agent-1';

function agentsMap() {
  const agent = defineAgent({ id: defaultAgentId, instructions: 'Help.', model: stubModel });
  return new Map([[agent.id, agent]]);
}

function openOpts(
  sessionStore: MemoryStore,
  sessionId: string,
  extra: Omit<Parameters<typeof openRun>[1], 'defaultAgentId' | 'sessionStore' | 'sessionId'> = {},
) {
  return {
    sessionId,
    defaultAgentId,
    sessionStore,
    ...extra,
  };
}

describe('run identity', () => {
  it('conversation run is keyed by sessionId and stamped conversation', async () => {
    const store = new MemoryStore();
    const opened = await openRun(agentsMap(), openOpts(store, 'conv-sess', { input: 'hi' }));
    expect(opened.runState.runId).toBe('conv-sess');
    expect(opened.runState.kind).toBe('conversation');
    expect(runKind(opened.runState)).toBe('conversation');
  });

  it('legacy session-keyed run without kind still resumes', async () => {
    const store = new MemoryStore();
    const sessionId = 'legacy-sess';
    await store.save(makeTestSession(sessionId));
    const runStore = new SessionRunStore(store, sessionId);
    const legacy = makeRunState(sessionId, sessionId);
    delete (legacy as { kind?: string }).kind;
    await runStore.initRun(legacy);

    const resumed = await openRun(agentsMap(), openOpts(store, sessionId, { input: 'hello again' }));
    expect(resumed.runState.runId).toBe(sessionId);
    expect(resumed.runState.kind).toBe('conversation');
    expect(resumed.runState.messages.at(-1)).toEqual({ role: 'user', content: 'hello again' });
  });

  it('unknown runId fails closed instead of opening the conversation run', async () => {
    const store = new MemoryStore();
    await openRun(agentsMap(), openOpts(store, 'known-sess', { input: 'hi' }));

    await expect(
      openRun(agentsMap(), openOpts(store, 'known-sess', { runId: 'does-not-exist' })),
    ).rejects.toBeInstanceOf(RunNotFoundError);
  });

  it('a runId belonging to another session fails closed', async () => {
    const store = new MemoryStore();
    await openRun(agentsMap(), openOpts(store, 'sess-victim', { input: 'hi' }));
    await openRun(agentsMap(), openOpts(store, 'sess-attacker', { input: 'hi' }));

    await expect(
      openRun(agentsMap(), openOpts(store, 'sess-attacker', { runId: 'sess-victim' })),
    ).rejects.toBeInstanceOf(RunNotFoundError);
  });

  it('mintRunId uses the supplied uuid source so a journaled mint is stable', () => {
    expect(mintRunId(() => 'fixed-id')).toBe('fixed-id');
  });
});

describe('Runtime.getRun', () => {
  it('returns the conversation run when addressed by sessionId', async () => {
    const store = new MemoryStore();
    await openRun(agentsMap(), openOpts(store, 'get-conv', { input: 'hi' }));
    const runtime = createRuntime({
      agents: [defineAgent({ id: defaultAgentId, instructions: 'Help.', model: stubModel })],
      defaultAgentId,
      sessionStore: store,
      defaultModel: stubModel,
    });
    const run = await runtime.getRun('get-conv', 'get-conv');
    expect(run?.runId).toBe('get-conv');
    expect(run?.kind).toBe('conversation');
  });

  it('returns null for an unknown runId', async () => {
    const store = new MemoryStore();
    const runtime = createRuntime({
      agents: [defineAgent({ id: defaultAgentId, instructions: 'Help.', model: stubModel })],
      defaultAgentId,
      sessionStore: store,
      defaultModel: stubModel,
    });
    expect(await runtime.getRun('missing-sess', 'missing-run')).toBeNull();
  });

  it('returns null when a runId is queried under another session', async () => {
    const store = new MemoryStore();
    await openRun(agentsMap(), openOpts(store, 'owner-sess', { input: 'hi' }));
    const runtime = createRuntime({
      agents: [defineAgent({ id: defaultAgentId, instructions: 'Help.', model: stubModel })],
      defaultAgentId,
      sessionStore: store,
      defaultModel: stubModel,
    });
    expect(await runtime.getRun('other-sess', 'owner-sess')).toBeNull();
  });
});

describe('unknown runId must not create a session', () => {
  it('probing an unknown runId under a nonexistent sessionId does not create a session', async () => {
    const store = new MemoryStore();
    await expect(
      openRun(agentsMap(), openOpts(store, 'ghost-sess', { runId: 'ghost-run' })),
    ).rejects.toBeInstanceOf(RunNotFoundError);
    expect(await store.get('ghost-sess')).toBeNull();
  });
});
