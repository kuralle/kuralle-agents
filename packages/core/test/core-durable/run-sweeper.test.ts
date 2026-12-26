import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import { defineAgent } from '../../src/types/agentConfig.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { SessionRunStore } from '../../src/runtime/durable/SessionRunStore.js';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { defineTool } from '../../src/tools/effect/defineTool.js';
import { openRun } from '../../src/runtime/openRun.js';
import { recordSignalDelivery } from '../../src/runtime/durable/replay.js';
import {
  recoverOrphanedRuns,
  sweepDeadlines,
  type RecoveredRunOutcome,
} from '../../src/runtime/durable/sweep.js';
import { isRunLeaseStale } from '../../src/runtime/durable/runLease.js';
import {
  DEADLINE_EXPIRED_REASON,
  deadlineExpiryDelivery,
} from '../../src/runtime/durable/deadlineExpiry.js';
import {
  createInProcessScheduler,
  createSweepJobRunner,
  isSweepJob,
  startRunSweeper,
  sweepJob,
  SWEEP_JOB_KIND,
} from '../../src/scheduler/index.js';
import { SuspendError } from '../../src/runtime/durable/RunStore.js';
import type { ChannelDriver } from '../../src/types/channel.js';
import { buildCtx, makeTestSession, setupDurableHarness, stubModel } from './helpers.js';
import { mockV3StreamTextModel } from '../helpers/mockLanguageModelV3Results.js';

const defaultAgentId = 'agent-1';

describe('run lease', () => {
  it('is taken at openRun', async () => {
    const sessionStore = new MemoryStore();
    const agent = defineAgent({ id: defaultAgentId, instructions: 'Help.', model: stubModel });
    const opened = await openRun(new Map([[agent.id, agent]]), {
      sessionId: 'lease-open-sess',
      defaultAgentId,
      sessionStore,
      leaseHolder: 'holder-1',
    });
    expect(opened.runState.leaseHolder).toBe('holder-1');
    expect(opened.runState.leaseExpiresAt).toBeGreaterThan(Date.now());
  });

  it('is cleared when a turn closes', async () => {
    const sessionStore = new MemoryStore();
    const charge = defineTool({
      name: 'charge',
      description: 'Charge',
      input: z.object({ amount: z.number() }),
      execute: async () => ({ charged: true }),
    });
    const agent = defineAgent({
      id: defaultAgentId,
      instructions: 'Help.',
      model: stubModel,
      tools: { charge },
    });
    const runtime = createRuntime({
      agents: [agent],
      defaultAgentId,
      sessionStore,
      defaultModel: stubModel,
    });
    const driver: ChannelDriver = {
      async runAgentTurn(_node, ctx) {
        await ctx.tool('charge', { amount: 1 });
        return { text: 'Charged.', toolResults: [] };
      },
      async awaitUser() {
        return { type: 'message', input: '' };
      },
    };
    await runtime.run({
      sessionId: 'lease-close-sess',
      input: 'charge me',
      driver,
    });
    const store = new SessionRunStore(sessionStore, 'lease-close-sess');
    const state = await store.getRunState('lease-close-sess');
    expect(state?.leaseHolder).toBeUndefined();
    expect(state?.leaseExpiresAt).toBeUndefined();
  });
});

describe('crash recovery scan', () => {
  it('does not recover a run with a fresh lease (skippedLive)', async () => {
    const sessionId = 'live-lease-sess';
    const sessionStore = new MemoryStore();
    await sessionStore.save(makeTestSession(sessionId));
    const journal = new SessionRunStore(sessionStore, sessionId);
    const now = Date.now();
    await journal.initRun({
      runId: sessionId,
      sessionId,
      status: 'running',
      activeAgentId: defaultAgentId,
      state: {},
      messages: [],
      createdAt: now,
      updatedAt: now,
      leaseHolder: 'replica-a',
      leaseExpiresAt: now + 60_000,
    });

    const runtime = createRuntime({
      agents: [defineAgent({ id: defaultAgentId, instructions: 'Help.', model: stubModel })],
      defaultAgentId,
      sessionStore,
      defaultModel: stubModel,
    });
    const report = await recoverOrphanedRuns(runtime);
    expect(report.skippedLive).toBe(1);
    expect(report.recovered).toEqual([]);
    expect((await journal.getRunState(sessionId))?.status).toBe('running');
  });
});

describe('replies produced by a sweep', () => {
  it('returns the reply of a recovered run and passes it to onRecovered', async () => {
    const sessionId = 'orphan-sess';
    const sessionStore = new MemoryStore();
    await sessionStore.save(makeTestSession(sessionId));
    const now = Date.now();
    await new SessionRunStore(sessionStore, sessionId).initRun({
      runId: sessionId,
      sessionId,
      status: 'running',
      activeAgentId: defaultAgentId,
      state: {},
      messages: [{ role: 'user', content: 'What do I owe?' }],
      createdAt: now,
      updatedAt: now,
      leaseHolder: 'crashed-replica',
      leaseExpiresAt: now - 1,
    });
    const runtime = createRuntime({
      agents: [
        defineAgent({
          id: defaultAgentId,
          instructions: 'Help.',
          model: mockV3StreamTextModel('You owe 4200.'),
        }),
      ],
      defaultAgentId,
      sessionStore,
    });

    const sent: RecoveredRunOutcome[] = [];
    const report = await recoverOrphanedRuns(runtime, {
      onRecovered: (outcome) => {
        sent.push(outcome);
      },
    });

    expect(report.outcomes[0]?.result.text).toBe('You owe 4200.');
    expect(report.recovered.map((ref) => ref.runId)).toEqual([sessionId]);
    expect(sent.map(({ ref, result }) => [ref.runId, result.text])).toEqual([
      [sessionId, 'You owe 4200.'],
    ]);
  });

  it('passes the reply to an expired wait to onDelivered', async () => {
    const sessionStore = new MemoryStore();
    const runtime = createRuntime({
      agents: [defineAgent({ id: defaultAgentId, instructions: 'Help.', model: mockV3StreamTextModel('That request timed out.') })],
      defaultAgentId,
      sessionStore,
    });
    await runtime.run({
      sessionId: 'expired-sess',
      input: 'go',
      driver: {
        async runAgentTurn(_node, ctx) {
          await ctx.signal('continue', { schema: z.object({}).strict(), deadline: Date.now() - 5_000 });
          return { text: 'unreachable', toolResults: [] };
        },
        async awaitUser() {
          return { type: 'message', input: '' };
        },
      },
    });

    const sent: Array<[string, string]> = [];
    await sweepDeadlines(runtime, {
      onDelivered: ({ ref, result }) => {
        sent.push([ref.runId, result.text]);
      },
    });
    expect(sent).toEqual([['expired-sess', 'That request timed out.']]);
  });
});

describe('sweepDeadlines', () => {
  it('delivers a deny on a past deadline and leaves a future deadline untouched', async () => {
    const sessionStore = new MemoryStore();
    const outcomes: Array<{ approved?: boolean; reason?: string }> = [];

    const makeDriver = (deadlineOffsetMs: number): ChannelDriver => ({
      async runAgentTurn(_node, ctx) {
        const result = (await ctx.signal('continue', {
          schema: z.object({}).strict(),
          deadline: Date.now() + deadlineOffsetMs,
        })) as { approved?: boolean; reason?: string };
        outcomes.push(result);
        return { text: result.approved === false ? 'denied' : 'ok', toolResults: [] };
      },
      async awaitUser() {
        return { type: 'message', input: '' };
      },
    });

    const agent = defineAgent({
      id: defaultAgentId,
      instructions: 'Help.',
      model: mockV3StreamTextModel('ok'),
    });
    const runtime = createRuntime({
      agents: [agent],
      defaultAgentId,
      sessionStore,
      defaultModel: mockV3StreamTextModel('ok'),
    });

    await runtime.run({
      sessionId: 'past-sess',
      input: 'go',
      driver: makeDriver(-5_000),
    });
    await runtime.run({
      sessionId: 'future-sess',
      input: 'go',
      driver: makeDriver(60_000),
    });

    const pastStore = new SessionRunStore(sessionStore, 'past-sess');
    const futureStore = new SessionRunStore(sessionStore, 'future-sess');

    expect((await pastStore.getRunState('past-sess'))?.status).toBe('paused');
    expect((await futureStore.getRunState('future-sess'))?.status).toBe('paused');

    const delivered = await sweepDeadlines(runtime);
    expect(delivered.map((ref) => ref.runId)).toEqual(['past-sess']);
    expect((await futureStore.getRunState('future-sess'))?.status).toBe('paused');
    expect((await futureStore.getRunState('future-sess'))?.waitingFor?.signalName).toBe('continue');
  });
});

describe('deadline-expired signal path', () => {
  it('rejects a late user delivery and accepts a system deadline-expired deny', async () => {
    const { session, runStore, runState } = await setupDurableHarness();
    const ctx = await buildCtx({
      session,
      runStore,
      runState,
      toolExecutor: { execute: async () => ({}), getTool: () => undefined },
    });
    await expect(
      ctx.signal('continue', {
        schema: z.object({}).strict(),
        deadline: Date.now() - 1_000,
      }),
    ).rejects.toBeInstanceOf(SuspendError);

    const paused = (await runStore.getRunState(runState.runId))!;
    await expect(
      recordSignalDelivery(runStore, paused, {
        signalId: 'late-user',
        requestId: paused.waitingFor!.requestId,
        name: 'continue',
        actor: { id: 'user-1', type: 'user' },
        payload: {},
      }),
    ).rejects.toThrow('expired before delivery');

    const recorded = await recordSignalDelivery(
      runStore,
      paused,
      deadlineExpiryDelivery(paused.waitingFor!),
    );
    expect(recorded).toBe(true);
    const steps = await runStore.getSteps(runState.runId);
    expect(steps[0]?.result).toMatchObject({
      approved: false,
      reason: DEADLINE_EXPIRED_REASON,
    });
  });
});

describe('sweep scheduler', () => {
  it('startRunSweeper enqueues a sweep job the runner executes', async () => {
    let fires = 0;
    const runtime = {
      run: () => {
        throw new Error('run should not be called with an empty store');
      },
      getRunStore: () => ({
        async *listRuns() {},
        async deleteRun() {},
        async appendStep() {},
        async finalizeStep() {},
        async getSteps() {
          return [];
        },
        async getRunState() {
          return null;
        },
        async putRunState() {},
      }),
    };
    let fire: (() => void) | undefined;
    const scheduler = createInProcessScheduler({
      run: async (job) => {
        expect(isSweepJob(job)).toBe(true);
        expect(job.kind).toBe(SWEEP_JOB_KIND);
        fires += 1;
        await createSweepJobRunner(runtime)(job);
      },
      timer: {
        set: (fn) => {
          fire = fn;
          return 1;
        },
        clear: () => {},
      },
    });

    await startRunSweeper(scheduler, { intervalMs: 1_000, delayMs: 1_000 });
    expect(fires).toBe(0);
    fire!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fires).toBe(1);
  });

  it('sweepJob is identifiable', () => {
    expect(isSweepJob(sweepJob())).toBe(true);
    expect(isSweepJob({ kind: 'other', payload: {} })).toBe(false);
  });
});

describe('isRunLeaseStale', () => {
  it('treats missing and past leases as stale and a future lease as live', () => {
    const now = 1_700_000_000_000;
    expect(isRunLeaseStale(undefined, now)).toBe(false);
    expect(isRunLeaseStale(now - 1, now)).toBe(true);
    expect(isRunLeaseStale(now + 1, now)).toBe(false);
  });
});
