import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import { MockLanguageModelV3 } from 'ai/test';
import { createRuntime, type RunOptions } from '../../src/runtime/Runtime.js';
import { RunLeaseLostError, type RunStore } from '../../src/runtime/durable/RunStore.js';
import { SessionRunStore } from '../../src/runtime/durable/SessionRunStore.js';
import { recoverOrphanedRuns } from '../../src/runtime/durable/sweep.js';
import { readSessionDurableRuns, type RunState } from '../../src/runtime/durable/types.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { UncertainEffectError } from '../../src/tools/effect/errors.js';
import { defineTool } from '../../src/tools/effect/defineTool.js';
import { defineAgent } from '../../src/types/agentConfig.js';
import { scriptedStreamModel, type ScriptedStep } from '../helpers/scriptedStreamModel.js';
import { waitUntil } from '../helpers/waitUntil.js';
import { VersionedRunStore } from '../helpers/versionedRunStore.js';

const SESSION = 'turn-replay';
const ASK: RunOptions = { sessionId: SESSION, input: 'Refund my order', idempotencyKey: 'msg-1' };
const REFUNDED = 'Your refund is on its way.';

const call = (name: string, input: Record<string, unknown> = {}): ScriptedStep => ({
  tools: [{ name, input }],
});

/** Asks for a refund until it is shown one. Each process words the note its own way. */
const refundAgent = (note: string) => (shown: string): ScriptedStep =>
  shown.includes('"refunded":true') ? { text: REFUNDED } : call('refund', { note });

/** Everything outside the process: what was refunded, by the note of the call that did it. */
type World = { refunds: string[]; lookups: number; readings: number };
const newWorld = (): World => ({ refunds: [], lookups: 0, readings: 0 });

function startProcess(
  sessionStore: MemoryStore,
  world: World,
  steps: Parameters<typeof scriptedStreamModel>[0],
  options: { runStore?: RunStore; beforeAnswer?: () => Promise<void> } = {},
) {
  const { model: script, calls } = scriptedStreamModel(steps);
  const model = new MockLanguageModelV3({
    doStream: async (request) => {
      await options.beforeAnswer?.();
      return script.doStream(request);
    },
  });
  const refund = defineTool({
    name: 'refund',
    description: 'Refund the order',
    input: z.object({ note: z.string() }),
    execute: async ({ note }) => {
      world.refunds.push(note);
      return { refunded: true };
    },
  });
  const lookup = defineTool({
    name: 'lookup',
    description: 'Look the order up',
    input: z.object({}),
    parallelSafe: true,
    execute: async () => ({ order: 7, lookup: ++world.lookups }),
  });
  const prepare = defineTool({
    name: 'prepare',
    description: 'Prepare the refund',
    input: z.object({}),
    execute: async (_args, ctx) => ctx!.tool('lookup', {}),
  });
  const approvedRefund = defineTool({
    name: 'approved_refund',
    description: 'Refund with approval',
    input: z.object({ note: z.string() }),
    needsApproval: true,
    parallelSafe: true,
    execute: async ({ note }) => {
      world.refunds.push(note);
      return { refunded: true };
    },
  });
  const reviewed = defineTool({
    name: 'reviewed_refund',
    description: 'Refund after a review',
    input: z.object({ note: z.string() }),
    execute: async ({ note }, ctx) => {
      await ctx!.tool('lookup', {});
      return ctx!.tool('approved_refund', { note });
    },
  });
  const clock = defineTool({
    name: 'clock',
    description: 'Read the clock',
    input: z.object({}),
    replay: false,
    execute: async () => ({ reading: ++world.readings }),
  });
  const tools = {
    refund,
    lookup,
    prepare,
    clock,
    approved_refund: approvedRefund,
    reviewed_refund: reviewed,
  };
  const runtime = createRuntime({
    agents: [
      defineAgent({ id: 'front', instructions: 'Help.', model, tools, handoffs: ['refunds'] }),
      defineAgent({ id: 'refunds', instructions: 'Refund.', model, tools }),
    ],
    defaultAgentId: 'front',
    sessionStore,
    runStore: options.runStore,
  });
  return { runtime, calls };
}

const runs = (sessionStore: MemoryStore) => new SessionRunStore(sessionStore, SESSION);
const readRun = async (sessionStore: MemoryStore): Promise<RunState> =>
  (await runs(sessionStore).getRunState(SESSION))!;

/**
 * Runs `steps` and then dies while the model is asked again. What is left is the store as `kill -9`
 * leaves it, with a lease that has expired.
 */
async function crashAfter(steps: ScriptedStep[], world: World): Promise<MemoryStore> {
  const live = new MemoryStore();
  const dying = startProcess(live, world, [...steps, { hang: true }]);
  void dying.runtime.run(ASK).catch(() => undefined);
  await waitUntil(() => dying.calls.length > steps.length);
  const disk = new MemoryStore();
  await disk.save({ ...structuredClone((await live.get(SESSION))!), version: undefined });
  const run = await readRun(disk);
  await runs(disk).putRunState({ ...run, leaseExpiresAt: Date.now() - 1 });
  return disk;
}

const REFUND = call('refund', { note: 'late delivery' });
const HANDOFF = call('transfer_to_agent', { targetAgentId: 'refunds', reason: 'refund' });

describe.each([
  ['a sweep', async (runtime: ReturnType<typeof startProcess>['runtime']) => {
    expect((await recoverOrphanedRuns(runtime)).recovered).toHaveLength(1);
  }],
  ['a second delivery', async (runtime: ReturnType<typeof startProcess>['runtime']) => {
    expect((await runtime.run(ASK)).text).toBe(REFUNDED);
  }],
] as const)('a turn that %s continues after a crash', (_how, resume) => {
  it.each([
    ['refunds', [REFUND]],
    ['runs a tool that calls another tool, then refunds', [call('prepare'), REFUND]],
    ['hands off, then refunds', [HANDOFF, REFUND]],
    ['refunds, then reads the clock', [REFUND, call('clock')]],
  ])('refunds once when it %s', async (_turn, steps) => {
    const world = newWorld();
    const disk = await crashAfter(steps, world);
    expect(world.refunds).toEqual(['late delivery']);

    const next = startProcess(disk, world, refundAgent('the parcel came late'));
    await resume(next.runtime);
    expect(world.refunds).toEqual(['late delivery']);
    expect(next.calls).toHaveLength(1);
    expect((await readRun(disk)).messages.at(-1)).toEqual({ role: 'assistant', content: REFUNDED });
  });
});

it('runs a `replay: false` tool again, and only that tool', async () => {
  const world = newWorld();
  const disk = await crashAfter([REFUND, call('clock')], world);
  const next = startProcess(disk, world, [{ text: REFUNDED }]);
  await next.runtime.run(ASK);
  expect(world).toMatchObject({ refunds: ['late delivery'], readings: 2 });
  expect(next.calls[0]?.prompt).toContain('"reading":2');
});

it('refunds once when the model also named a tool that does not exist', async () => {
  const world = newWorld();
  const disk = await crashAfter([call('no_such_tool'), REFUND], world);
  const next = startProcess(disk, world, refundAgent('the parcel came late'));
  expect((await next.runtime.run(ASK)).text).toBe(REFUNDED);
  expect(world.refunds).toEqual(['late delivery']);
  expect(next.calls).toHaveLength(1);
  expect(next.calls[0]?.prompt).toContain('no_such_tool');
});

it('streams the text the model wrote beside a call, without asking for it again', async () => {
  const world = newWorld();
  const disk = await crashAfter([{ text: 'One moment.', ...REFUND }], world);
  const next = startProcess(disk, world, [{ text: REFUNDED }]);
  expect((await next.runtime.run(ASK)).text).toBe(`One moment.\n\n${REFUNDED}`);
});

describe('a new message after a turn that never replied', () => {
  const AGAIN: RunOptions = { sessionId: SESSION, input: 'Hello? Did it work?' };

  it('shows the model what the crashed turn did', async () => {
    const world = newWorld();
    const disk = await crashAfter([REFUND], world);
    const next = startProcess(disk, world, refundAgent('customer asks again'));
    expect((await next.runtime.run(AGAIN)).text).toBe(REFUNDED);
    expect(world.refunds).toEqual(['late delivery']);
    const { messages } = await readRun(disk);
    expect(messages.map(({ role }) => role)).toEqual(['user', 'assistant', 'tool', 'user', 'assistant']);
  });

  it('shows the model what the cancelled turn did', async () => {
    const world = newWorld();
    const sessionStore = new MemoryStore();
    const first = startProcess(sessionStore, world, [REFUND, { hang: true }]);
    const controller = new AbortController();
    const running = first.runtime.run({ ...ASK, abortSignal: controller.signal });
    await waitUntil(() => first.calls.length >= 2);
    controller.abort(new Error('customer left'));
    await Promise.resolve(running).catch(() => undefined);

    const next = startProcess(sessionStore, world, refundAgent('customer asks again'));
    expect((await next.runtime.run(AGAIN)).text).toBe(REFUNDED);
    expect(world.refunds).toEqual(['late delivery']);
  });

  it.each([
    ['crashed', () => crashAfter([REFUND], newWorld())],
    ['replied', async () => {
      const sessionStore = new MemoryStore();
      await startProcess(sessionStore, newWorld(), [REFUND, { text: REFUNDED }]).runtime.run(ASK);
      return sessionStore;
    }],
  ])('shows a turn that %s once, however many messages follow', async (_end, arrange) => {
    const world = newWorld();
    const disk = await arrange();
    await startProcess(disk, world, [{ text: REFUNDED }]).runtime.run(AGAIN);
    const next = startProcess(disk, world, [{ text: 'You are welcome.' }]);
    await next.runtime.run({ sessionId: SESSION, input: 'Thanks' });
    expect(next.calls[0]?.prompt.split('"refunded":true')).toHaveLength(2);
  });
});

async function pauseForApproval(steps: ScriptedStep[], world: World) {
  const sessionStore = new MemoryStore();
  await startProcess(sessionStore, world, steps).runtime.run(ASK);
  const pending = (await readRun(sessionStore)).waitingFor!;
  const approve: RunOptions = {
    sessionId: SESSION,
    signalDelivery: {
      signalId: 'decision-1',
      requestId: pending.requestId,
      name: pending.signalName,
      decision: 'approve',
      actor: { id: 'supervisor', type: 'user' },
    },
  };
  return { sessionStore, approve };
}

it('keeps what led to an approval when the process dies before it saves that part', async () => {
  const world = newWorld();
  const steps = [REFUND, call('approved_refund', { note: 'delivery fee' })];
  const { sessionStore, approve } = await pauseForApproval(steps, world);
  const run = await readRun(sessionStore);
  delete run.waitingFor!.continuation;
  await runs(sessionStore).putRunState({ ...run, modelDecisions: { made: 2, settled: 0 } });

  const next = startProcess(sessionStore, world, [{ text: REFUNDED }]);
  expect((await next.runtime.run(approve)).text).toBe(REFUNDED);
  expect(world.refunds).toEqual(['late delivery', 'delivery fee']);
  const { messages } = await readRun(sessionStore);
  expect(messages.map(({ role }) => role)).toEqual([
    'user', 'assistant', 'tool', 'assistant', 'tool', 'assistant',
  ]);
});

describe('an approval that a tool asks for while it runs', () => {
  const ASK_REVIEW = call('reviewed_refund', { note: 'late delivery' });

  it('lets the same call finish, and the model reads its result', async () => {
    const world = newWorld();
    const { sessionStore, approve } = await pauseForApproval([call('prepare'), ASK_REVIEW], world);
    expect(world).toMatchObject({ refunds: [], lookups: 2 });

    const next = startProcess(sessionStore, world, refundAgent('approved'));
    expect((await next.runtime.run(approve)).text).toBe(REFUNDED);
    expect(world).toMatchObject({ refunds: ['late delivery'], lookups: 2 });
  });

  it('does not hide an earlier refund from a customer who writes while it waits', async () => {
    const world = newWorld();
    const { sessionStore } = await pauseForApproval([REFUND, ASK_REVIEW], world);
    const next = startProcess(sessionStore, world, refundAgent('customer asks again'));
    await next.runtime.run({ sessionId: SESSION, input: 'Hello?' });
    expect(world.refunds).toEqual(['late delivery']);
  });
});

describe('a turn whose run another process took over', () => {
  it.each([
    ['a store that checks the lease itself', (session: MemoryStore) => runs(session)],
    ['a store that does not', () => new VersionedRunStore()],
  ])('starts no tool and sends no reply, with %s', async (_kind, open) => {
    const sessionStore = new MemoryStore();
    const store = open(sessionStore);
    const world = newWorld();
    const frozen = startProcess(sessionStore, world, refundAgent('late delivery'), {
      runStore: store,
      beforeAnswer: async () => {
        const run = (await store.getRunState(SESSION))!;
        await store.putRunState({ ...run, leaseHolder: 'other', leaseExpiresAt: Date.now() + 60_000 });
      },
    });
    await expect(Promise.resolve(frozen.runtime.run(ASK))).rejects.toBeInstanceOf(RunLeaseLostError);
    expect(world.refunds).toEqual([]);
    const run = (await store.getRunState(SESSION))!;
    expect(run.leaseHolder).toBe('other');
    expect(run.messages.map(({ role }) => role)).toEqual(['user']);
  });
});

describe('an outcome that a person records after a crash inside the tool', () => {
  const FEE = call('settle_fee');

  async function crashInsideTool(): Promise<MemoryStore> {
    const live = new MemoryStore();
    let started = false;
    const { model } = scriptedStreamModel([FEE]);
    const runtime = feeRuntime(live, model, () => {
      started = true;
      return new Promise(() => undefined);
    });
    void Promise.resolve(runtime.run(ASK)).catch(() => undefined);
    await waitUntil(() => started);
    const disk = new MemoryStore();
    await disk.save({ ...structuredClone((await live.get(SESSION))!), version: undefined });
    return disk;
  }

  const feeRuntime = (
    sessionStore: MemoryStore,
    model: ReturnType<typeof scriptedStreamModel>['model'],
    execute: () => Promise<unknown>,
  ) =>
    createRuntime({
      agents: [
        defineAgent({
          id: 'front',
          instructions: 'Help.',
          model,
          tools: {
            settle_fee: defineTool({
              name: 'settle_fee',
              description: 'Settle the fee',
              input: z.object({}),
              execute,
            }),
          },
        }),
      ],
      defaultAgentId: 'front',
      sessionStore,
    });

  it.each([
    ['a new message', { input: 'Did it work?' }],
    ['a run without input', {}],
  ] as Array<[string, Partial<RunOptions>]>)('is what the model reads after %s', async (_how, next) => {
    const disk = await crashInsideTool();
    const { model, calls } = scriptedStreamModel([{ text: 'It is settled.' }]);
    let repeats = 0;
    const runtime = feeRuntime(disk, model, async () => ++repeats);
    const failure = await Promise.resolve(runtime.run({ sessionId: SESSION, ...next })).catch((e) => e);
    expect(failure).toBeInstanceOf(UncertainEffectError);

    await runtime.getRunStore(SESSION).finalizeStep(SESSION, failure.effectKey, {
      status: 'finished',
      result: { receipt: 'R-77' },
      finishedAt: Date.now(),
    });
    expect((await runtime.run({ sessionId: SESSION, ...next })).text).toBe('It is settled.');
    expect(calls[0]?.prompt).toContain('R-77');
    expect(repeats).toBe(0);
  });
});

it('stops when an older version opened the turn and one of its tools already ran', async () => {
  const world = newWorld();
  const disk = await crashAfter([REFUND], world);
  const session = (await disk.get(SESSION))!;
  const persisted = readSessionDurableRuns(session)[SESSION]!;
  delete persisted.runState.modelDecisions;
  persisted.steps = persisted.steps
    .filter((step) => step.kind !== 'model')
    .map((step, index) => ({ ...step, index }));
  await disk.save(session);

  const next = startProcess(disk, world, refundAgent('the parcel came late'));
  await expect(Promise.resolve(next.runtime.run(ASK))).rejects.toBeInstanceOf(UncertainEffectError);
  expect(world.refunds).toEqual(['late delivery']);
});
