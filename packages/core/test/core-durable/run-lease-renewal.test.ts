import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { z } from 'zod';
import { MockLanguageModelV3 } from 'ai/test';
import { createRuntime } from '../../src/runtime/Runtime.js';
import type { RunStore } from '../../src/runtime/durable/RunStore.js';
import { SessionRunStore } from '../../src/runtime/durable/SessionRunStore.js';
import { recoverOrphanedRuns } from '../../src/runtime/durable/sweep.js';
import type { RunState } from '../../src/runtime/durable/types.js';
import { StaleWriteError } from '../../src/session/SessionStore.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { defineTool } from '../../src/tools/effect/defineTool.js';
import { defineAgent } from '../../src/types/agentConfig.js';
import { scriptedStreamModel, type ScriptedStep } from '../helpers/scriptedStreamModel.js';

const SESSION = 'lease-renewal';
const TTL = 150;
const SLOW = TTL * 4;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Rejects a save made from an outdated read, as the Postgres and Durable Object stores do. */
class VersionedRunStore extends SessionRunStore {
  private readonly versions = new Map<string, number>();
  override renewLease = undefined as unknown as SessionRunStore['renewLease'];

  override async getRunState(runId: string): Promise<RunState | null> {
    const version = this.versions.get(runId);
    const state = await super.getRunState(runId);
    return state && Object.assign(state, { version });
  }

  override async putRunState(state: RunState & { version?: number }): Promise<void> {
    const saved = this.versions.get(state.runId) ?? 0;
    if (state.version && state.version !== saved) {
      throw new StaleWriteError(state.runId, state.version, saved);
    }
    this.versions.set(state.runId, saved + 1);
    await super.putRunState(state);
    state.version = saved + 1;
  }

  override async initRun(state: RunState & { version?: number }): Promise<void> {
    await super.initRun(state);
    this.versions.set(state.runId, 1);
    state.version = 1;
  }
}

/** Counts the writes that reach the session, including those of the run store that lives in it. */
class CountingStore extends MemoryStore {
  saves = 0;
  failNext = 0;
  latencyMs = 0;
  override async get(id: string) {
    const session = await super.get(id);
    if (this.latencyMs) await sleep(this.latencyMs);
    return session;
  }
  override async save(session: Parameters<MemoryStore['save']>[0]) {
    if (this.latencyMs) await sleep(this.latencyMs);
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new Error('database unavailable');
    }
    const saved = await super.save(session);
    this.saves += 1;
    return saved;
  }
}

function setup(kind: 'session' | 'versioned') {
  const sessionStore = new CountingStore();
  const custom = kind === 'versioned' ? new VersionedRunStore(sessionStore, SESSION) : undefined;
  const runs: RunStore = custom ?? new SessionRunStore(sessionStore, SESSION);

  const startProcess = (
    steps: ScriptedStep[],
    options: {
      execute?: () => Promise<unknown>;
      modelDelayMs?: number;
      needsApproval?: boolean;
      ttlMs?: number;
    } = {},
  ) => {
    const { model, calls } = scriptedStreamModel(steps);
    const slowModel = new MockLanguageModelV3({
      doStream: async (request) => {
        await sleep(options.modelDelayMs ?? 0);
        return model.doStream(request);
      },
    });
    const work = defineTool({
      name: 'work',
      description: 'Do the work',
      input: z.object({}),
      needsApproval: options.needsApproval,
      execute: options.execute ?? (async () => ({ ok: true })),
    });
    const runtime = createRuntime({
      agents: [defineAgent({ id: 'agent', instructions: 'Help.', model: slowModel, tools: { work } })],
      defaultAgentId: 'agent',
      sessionStore,
      runStore: custom,
      runLeaseTtlMs: options.ttlMs ?? TTL,
    });
    return { runtime, calls };
  };
  const readRun = async () => (await runs.getRunState(SESSION))!;
  return { sessionStore, runs, startProcess, readRun };
}

const CALL: ScriptedStep = { tools: [{ name: 'work', input: {} }] };
const START = { sessionId: SESSION, input: 'Go' };

const rejections: unknown[] = [];
const onRejection = (error: unknown) => void rejections.push(error);
beforeEach(() => {
  rejections.length = 0;
  process.on('unhandledRejection', onRejection);
});
afterEach(() => {
  process.off('unhandledRejection', onRejection);
  expect(rejections).toEqual([]);
});

describe.each(['session', 'versioned'] as const)('the lease of a slow turn (%s run store)', (kind) => {
  it.each([
    ['tool', { execute: () => sleep(SLOW).then(() => ({ ok: true })) }],
    ['model call', { modelDelayMs: SLOW }],
  ])('stays fresh during a long %s, so recovery leaves the turn alone', async (_what, slow) => {
    const { startProcess } = setup(kind);
    const turn = startProcess([CALL, { text: 'Done.' }], slow);
    const running = turn.runtime.run(START);
    const other = startProcess([{ text: 'Stolen.' }]);
    for (let elapsed = 0; elapsed < SLOW - TTL; elapsed += TTL) {
      await sleep(TTL);
      expect(await recoverOrphanedRuns(other.runtime)).toMatchObject({ skippedLive: 1, recovered: [] });
    }
    expect((await running).text).toBe('Done.');
    expect(other.calls).toHaveLength(0);
  });

  it('does not make the saves of its own turn stale', async () => {
    const { startProcess, readRun, sessionStore } = setup(kind);
    // Slow saves, a renewal every 10 ms, and tool times that move the turn's saves across it.
    sessionStore.latencyMs = 3;
    let calls = 0;
    const execute = async () => {
      calls += 1;
      await sleep(calls * 2);
      return { ok: true };
    };
    const steps = [...Array.from({ length: 8 }, () => CALL), { text: 'Done.' }];
    const { runtime } = startProcess(steps, { execute, ttlMs: 30 });
    expect((await runtime.run(START)).text).toBe('Done.');
    expect(await readRun()).toMatchObject({ status: 'idle' });
  });

  it('stays fresh while an approved tool runs', async () => {
    const { startProcess, readRun } = setup(kind);
    const execute = () => sleep(SLOW).then(() => ({ ok: true }));
    const { runtime } = startProcess([CALL, { text: 'Done.' }], { execute, needsApproval: true });
    await runtime.run(START);
    const pending = (await readRun()).waitingFor!;
    const resumed = runtime.run({
      sessionId: SESSION,
      signalDelivery: {
        signalId: 'd1',
        requestId: pending.requestId,
        name: pending.signalName,
        decision: 'approve',
        actor: { id: 'supervisor', type: 'user' },
      },
    });
    await sleep(TTL * 3);
    const other = startProcess([]);
    expect((await recoverOrphanedRuns(other.runtime)).recovered).toEqual([]);
    expect((await readRun()).leaseExpiresAt).toBeGreaterThan(Date.now());
    expect((await resumed).text).toBe('Done.');
  });

  it.each([
    ['answers', [{ text: 'Done.' }], false],
    ['fails', [{ error: new Error('provider down') }], false],
    ['pauses for approval', [CALL], true],
  ] as Array<[string, ScriptedStep[], boolean]>)('is not renewed after the turn %s', async (_end, steps, needsApproval) => {
    const { startProcess, sessionStore, readRun } = setup(kind);
    const { runtime } = startProcess(steps, { modelDelayMs: TTL, needsApproval });
    await runtime.run(START).catch(() => undefined);
    const { saves } = sessionStore;
    await sleep(TTL * 2);
    expect(sessionStore.saves).toBe(saves);
    expect((await readRun()).leaseHolder).toBeUndefined();
  });

  it('is not renewed after a cancelled turn', async () => {
    const { startProcess, sessionStore } = setup(kind);
    const { runtime } = startProcess([{ hang: true }]);
    const controller = new AbortController();
    const running = runtime.run({ ...START, abortSignal: controller.signal });
    await sleep(TTL);
    controller.abort(new Error('customer left'));
    await Promise.resolve(running).catch(() => undefined);
    const { saves } = sessionStore;
    await sleep(TTL * 2);
    expect(sessionStore.saves).toBe(saves);
  });

  it('is left to another process that took it over', async () => {
    const { startProcess, runs, readRun, sessionStore } = setup(kind);
    let started = false;
    const { runtime } = startProcess([CALL], {
      execute: () => {
        started = true;
        return new Promise(() => undefined);
      },
    });
    void Promise.resolve(runtime.run(START)).catch(() => undefined);
    while (!started) await sleep(1);

    const taken = await readRun();
    taken.leaseHolder = 'other-process';
    taken.leaseExpiresAt = Date.now() + 60_000;
    await runs.putRunState(taken);
    const { saves } = sessionStore;
    await sleep(TTL * 2);
    expect(await readRun()).toMatchObject({
      leaseHolder: 'other-process',
      leaseExpiresAt: taken.leaseExpiresAt,
    });
    expect(sessionStore.saves).toBe(saves);
  });
});

it('expires when a turn fails before it can close, so recovery can take it', async () => {
  const { sessionStore, readRun } = setup('session');
  const runtime = createRuntime({
    agents: [defineAgent({ id: 'agent', instructions: 'Help.' })],
    defaultAgentId: 'agent',
    sessionStore,
    runLeaseTtlMs: TTL,
  });
  await expect(runtime.run(START)).rejects.toThrow('requires agent.model');
  await sleep(TTL * 2);
  const { status, leaseExpiresAt } = await readRun();
  expect(status).toBe('running');
  expect(leaseExpiresAt).toBeLessThan(Date.now());
});

it('survives a store that is unavailable for one renewal', async () => {
  const { startProcess, sessionStore, readRun } = setup('session');
  const { runtime } = startProcess([{ text: 'Done.' }], { modelDelayMs: SLOW });
  const running = runtime.run(START);
  await sleep(TTL / 6);
  sessionStore.failNext = 1;
  await sleep(TTL * 2);
  expect(sessionStore.failNext).toBe(0);
  expect((await readRun()).leaseExpiresAt).toBeGreaterThan(Date.now());
  expect((await running).text).toBe('Done.');
});

it('rejects a lease time that cannot work', () => {
  const agents = [defineAgent({ id: 'agent', instructions: 'Help.', model: scriptedStreamModel([]).model })];
  for (const runLeaseTtlMs of [0, -1, Number.NaN]) {
    expect(() => createRuntime({ agents, defaultAgentId: 'agent', runLeaseTtlMs })).toThrow('runLeaseTtlMs');
  }
});
