import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import type { ModelMessage } from 'ai';
import { createRuntime, type RunOptions } from '../../src/runtime/Runtime.js';
import type { RunStore } from '../../src/runtime/durable/RunStore.js';
import { SessionRunStore } from '../../src/runtime/durable/SessionRunStore.js';
import type { RunState, StepRecord } from '../../src/runtime/durable/types.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { RecoverableToolError, UncertainEffectError } from '../../src/tools/effect/errors.js';
import { defineTool } from '../../src/tools/effect/defineTool.js';
import { defineAgent } from '../../src/types/agentConfig.js';
import type { ToolContext } from '../../src/types/run-context.js';
import type { Session } from '../../src/types/session.js';
import { scriptedStreamModel, type ScriptedStep } from '../helpers/scriptedStreamModel.js';
import { waitUntil } from '../helpers/waitUntil.js';

const SESSION = 'interrupted-turn';
const ASK: RunOptions = { sessionId: SESSION, input: 'Go', idempotencyKey: 'msg-1' };
const HELLO: RunOptions = { sessionId: SESSION, input: 'Hello?' };

const call = (...names: string[]): ScriptedStep => ({
  tools: names.map((name) => ({ name, input: {} })),
});

interface World {
  /** Every effect outside the process, in order. */
  effects: string[];
  duringCharge?: () => Promise<void>;
  slow?: () => Promise<void>;
}

function tools(world: World) {
  const tool = (
    name: string,
    execute: (ctx: ToolContext) => Promise<unknown>,
    options: { needsApproval?: boolean; parallelSafe?: boolean; retryPending?: boolean } = {},
  ) =>
    defineTool({
      name,
      description: name,
      input: z.object({}),
      ...options,
      execute: async (_args, ctx) => execute(ctx!),
    });
  const effect = (name: string, options?: Parameters<typeof tool>[2]) =>
    tool(name, async () => {
      world.effects.push(name);
      return { done: name };
    }, options);
  const approved = { needsApproval: true };
  return {
    refund: effect('refund', { parallelSafe: true }),
    fee: effect('fee', approved),
    fee2: effect('fee2', approved),
    declined: tool('declined', async () => {
      throw new Error('card declined');
    }, approved),
    unknown_order: tool('unknown_order', async () => {
      throw new RecoverableToolError('no such order');
    }),
    charge: tool('charge', async (ctx) => {
      world.effects.push('charge');
      await world.duringCharge?.();
      return { charged: true, at: await ctx.now() };
    }),
    slow: tool('slow', async () => {
      await world.slow?.();
      return { done: 'slow' };
    }, { parallelSafe: true, retryPending: true }),
    refund_and_fee: tool('refund_and_fee', async (ctx) => {
      await ctx.tool('refund', {});
      return ctx.tool('fee', {});
    }),
    two_fees: tool('two_fees', async (ctx) => {
      await ctx.tool('fee', {});
      return ctx.tool('fee2', {});
    }),
    approved_with_fee: tool('approved_with_fee', async (ctx) => ctx.tool('fee', {}), approved),
    try_card: tool('try_card', async (ctx) =>
      ctx.tool('declined', {}).catch((error: Error) => {
        if (error.message !== 'card declined') throw error;
        return { fallback: 'invoice' };
      }),
    ),
    slow_and_fee: tool('slow_and_fee', async (ctx) =>
      Promise.all([ctx.tool('slow', {}), ctx.tool('fee', {})]),
    ),
  };
}

function startProcess(
  sessionStore: MemoryStore,
  world: World,
  steps: Parameters<typeof scriptedStreamModel>[0],
  runStore?: RunStore,
  thinking?: () => Promise<void>,
) {
  const { model, calls } = scriptedStreamModel(steps);
  const answerNow = model.doStream.bind(model);
  let thought = false;
  model.doStream = async (options) => {
    const answer = await answerNow(options);
    if (!thought) await thinking?.();
    thought = true;
    return answer;
  };
  const runtime = createRuntime({
    agents: [
      defineAgent({
        id: 'agent',
        instructions: 'Help.',
        model,
        tools: tools(world),
        guardrails: {
          input: [
            {
              id: 'no-abuse',
              process: async ({ input }) =>
                input.includes('ABUSE')
                  ? { action: 'block', message: 'Please stay polite.', reason: 'abuse' }
                  : { action: 'allow' },
            },
          ],
        },
      }),
    ],
    defaultAgentId: 'agent',
    sessionStore,
    runStore,
  });
  return { runtime, calls };
}

const runs = (sessionStore: MemoryStore) => new SessionRunStore(sessionStore, SESSION);
const readRun = async (sessionStore: MemoryStore): Promise<RunState> =>
  (await runs(sessionStore).getRunState(SESSION))!;

let deliveries = 0;
async function approval(sessionStore: MemoryStore): Promise<RunOptions> {
  const { requestId, signalName } = (await readRun(sessionStore)).waitingFor!;
  return {
    sessionId: SESSION,
    signalDelivery: {
      signalId: `decision-${++deliveries}`,
      requestId,
      name: signalName,
      decision: 'approve',
      actor: { id: 'supervisor', type: 'user' },
    },
  };
}

/** Keeps every state it saved, so a test can continue from the one a crash would have left. */
class RecordingStore extends MemoryStore {
  readonly saved: Session[] = [];

  override async save(session: Session) {
    const result = await super.save(session);
    this.saved.push(structuredClone((await this.get(session.id))!));
    return result;
  }

  async diskWhen(reached: (run: RunState, steps: StepRecord[]) => boolean): Promise<MemoryStore> {
    for (const session of this.saved) {
      const disk = new MemoryStore();
      await disk.save({ ...structuredClone(session), version: undefined });
      const run = await runs(disk).getRunState(SESSION);
      if (run && reached(run, await runs(disk).getSteps(SESSION))) return disk;
    }
    throw new Error('The store never held that state');
  }
}

const step = (steps: StepRecord[], name: string) => steps.find((record) => record.name === name);

/** A provider rejects a call without a result, two results for a call, or a result without a call. */
function expectValidTranscript(messages: ModelMessage[]) {
  const ids = { 'tool-call': [] as string[], 'tool-result': [] as string[] };
  for (const { content } of messages) {
    if (typeof content === 'string') continue;
    for (const part of content) {
      if (part.type === 'tool-call' || part.type === 'tool-result') ids[part.type].push(part.toolCallId);
    }
  }
  expect(new Set(ids['tool-call']).size).toBe(ids['tool-call'].length);
  expect([...ids['tool-result']].sort()).toEqual([...ids['tool-call']].sort());
}

async function runSaved(steps: ScriptedStep[]) {
  const sessionStore = new RecordingStore();
  const world: World = { effects: [] };
  await startProcess(sessionStore, world, steps).runtime.run(ASK);
  return { sessionStore, world };
}

describe('a turn that lost its run inside a tool', () => {
  it.each([
    ['a second delivery', ASK],
    ['a new message', HELLO],
  ])('does not repeat what the tool already did, on %s', async (_what, next) => {
    const sessionStore = new MemoryStore();
    const world: World = {
      effects: [],
      duringCharge: async () => {
        const run = await readRun(sessionStore);
        await runs(sessionStore).putRunState({
          ...run,
          leaseHolder: 'other',
          leaseExpiresAt: Date.now() - 1,
        });
      },
    };
    const first = startProcess(sessionStore, world, [call('charge')]);
    await Promise.resolve(first.runtime.run(ASK)).catch(() => undefined);

    const second = startProcess(sessionStore, world, [{ text: 'Charged.' }]);
    await expect(Promise.resolve(second.runtime.run(next))).rejects.toBeInstanceOf(UncertainEffectError);
    expect(world.effects).toEqual(['charge']);
  });
});

describe('a new message after a crash', () => {
  const STOP = 'STOP, do not refund';

  it.each([
    ['as input', { input: STOP }],
    ['in the history the caller sends', { historyDelta: [{ role: 'user', content: STOP }] }],
  ] as Array<[string, Partial<RunOptions>]>)('stops a tool that had not started, when it comes %s', async (_how, message) => {
    const { sessionStore } = await runSaved([call('refund'), { text: 'Refunded.' }]);
    const disk = await sessionStore.diskWhen(
      (_run, steps) => !!step(steps, 'model') && !step(steps, 'refund'),
    );
    const world: World = { effects: [] };
    const next = startProcess(disk, world, [{ text: 'Understood.' }]);
    expect((await next.runtime.run({ sessionId: SESSION, ...message })).text).toBe('Understood.');
    expect(world.effects).toEqual([]);
    expectValidTranscript((await readRun(disk)).messages);
  });

  it('still stops on an unknown outcome when a blocked message came first', async () => {
    const { sessionStore } = await runSaved([call('refund'), { text: 'Refunded.' }]);
    const disk = await sessionStore.diskWhen((_run, steps) => step(steps, 'refund')?.status === 'running');
    const world: World = { effects: [] };
    await startProcess(disk, world, []).runtime.run({ sessionId: SESSION, input: 'ABUSE' });
    const next = startProcess(disk, world, [call('refund'), { text: 'Refunded.' }]);
    await expect(Promise.resolve(next.runtime.run(HELLO))).rejects.toBeInstanceOf(UncertainEffectError);
    expect(world.effects).toEqual([]);
  });

  it('shows an approved call that had finished, and needs no second approval', async () => {
    const { sessionStore: paused } = await runSaved([call('fee')]);
    const sessionStore = new RecordingStore();
    await sessionStore.save({ ...(await paused.get(SESSION))!, version: undefined });
    const world: World = { effects: [] };
    await startProcess(sessionStore, world, [{ text: 'Paid.' }]).runtime.run(await approval(sessionStore));
    const disk = await sessionStore.diskWhen(
      (run, steps) => !!run.waitingFor && step(steps, 'fee')?.status === 'finished',
    );

    const next = startProcess(disk, world, [{ text: 'It is paid.' }]);
    await next.runtime.run(HELLO);
    expect(next.calls[0]?.prompt).toContain('"done":"fee"');
    expect(world.effects).toEqual(['fee']);
    const run = await readRun(disk);
    expect(run.waitingFor).toBeUndefined();
    expectValidTranscript(run.messages);
  });
});

describe('a message while a call waits for approval', () => {
  it.each([
    ['the model asked for it', [call('refund'), call('fee')]],
    ['another tool asked for it', [call('refund_and_fee')]],
  ])('shows what the turn did, and later what was approved, when %s', async (_who, steps) => {
    const { sessionStore, world } = await runSaved(steps);
    const asked = (await readRun(sessionStore)).waitingFor!.operation!.toolCallId;
    const waiting = startProcess(sessionStore, world, [{ text: 'It waits.' }, { text: 'Still.' }]);
    await waiting.runtime.run(HELLO);
    await waiting.runtime.run(HELLO);
    for (const { prompt } of waiting.calls) {
      expect(prompt.split('waits for a decision')).toHaveLength(2);
      expect(prompt).toMatch(/done\W+refund/);
    }
    expectValidTranscript((await readRun(sessionStore)).messages);

    const resumed = startProcess(sessionStore, world, [{ text: 'All paid.' }]);
    const handle = resumed.runtime.run(await approval(sessionStore));
    const finished: unknown[] = [];
    for await (const part of handle.events) {
      if (part.type === 'tool-result') finished.push(part.payload.toolCallId);
    }
    expect((await handle).text).toBe('All paid.');
    expect(finished).toEqual([asked]);
    expect(resumed.calls[0]?.prompt).toContain('"done":"fee"');
    expect(world.effects).toEqual(['refund', 'fee']);
    expectValidTranscript((await readRun(sessionStore)).messages);
  });
});

it('shows an approved call that waits for a second approval when the user writes', async () => {
  const { sessionStore, world } = await runSaved([call('approved_with_fee')]);
  await startProcess(sessionStore, world, []).runtime.run(await approval(sessionStore));
  const waiting = startProcess(sessionStore, world, [{ text: 'It waits.' }]);
  await waiting.runtime.run(HELLO);
  expect(waiting.calls[0]?.prompt).toContain('waits for a decision');

  const last = startProcess(sessionStore, world, [{ text: 'Paid.' }]);
  await last.runtime.run(await approval(sessionStore));
  expect(last.calls[0]?.prompt).toContain('"done":"fee"');
  expect(world.effects).toEqual(['fee']);
  const run = await readRun(sessionStore);
  expect(run.waitingFor).toBeUndefined();
  expectValidTranscript(run.messages);
});

describe('a turn that continues after an approval', () => {
  it.each([
    ['the model asks for another', [call('fee')], [call('fee2')], ['fee', 'fee2']],
    ['one tool needs two', [call('two_fees')], [], ['fee', 'fee2']],
    ['an approved tool needs one for a call inside it', [call('approved_with_fee')], [], ['fee']],
  ])('can wait again when %s', async (_why, first, second, effects) => {
    const { sessionStore, world } = await runSaved(first);
    const middle = startProcess(sessionStore, world, second);
    await middle.runtime.run(await approval(sessionStore));
    expect((await readRun(sessionStore)).status).toBe('paused');

    const last = startProcess(sessionStore, world, [{ text: 'Done.' }]);
    expect((await last.runtime.run(await approval(sessionStore))).text).toBe('Done.');
    expect(last.calls[0]?.prompt).toContain(`"done":"${effects.at(-1)}"`);
    expect(world.effects).toEqual(effects);
    const run = await readRun(sessionStore);
    expect(run).toMatchObject({ status: 'idle' });
    expect(run.waitingFor).toBeUndefined();
    expectValidTranscript(run.messages);
  });

  it('lets a tool handle the failure of a call that was approved', async () => {
    const { sessionStore, world } = await runSaved([call('try_card')]);
    const next = startProcess(sessionStore, world, [{ text: 'We will send an invoice.' }]);
    await next.runtime.run(await approval(sessionStore));
    expect(next.calls[0]?.prompt).toContain('"fallback":"invoice"');
  });

  it('answers every call of a batch whose first call was the one to approve', async () => {
    const { sessionStore, world } = await runSaved([call('fee', 'charge')]);
    const next = startProcess(sessionStore, world, [{ text: 'The fee is paid.' }]);
    await next.runtime.run(await approval(sessionStore));
    expect(next.calls[0]?.prompt).toContain('Not executed');
    expectValidTranscript((await readRun(sessionStore)).messages);
  });

  it('keeps its reply when a call of the earlier turn finishes late', async () => {
    let finish = () => {};
    let started = 0;
    const world: World = {
      effects: [],
      slow: () => (++started === 1 ? new Promise((resolve) => (finish = resolve)) : Promise.resolve()),
    };
    const sessionStore = new MemoryStore();
    await startProcess(sessionStore, world, [call('slow_and_fee')]).runtime.run(ASK);
    await startProcess(sessionStore, world, [{ text: 'All done.' }]).runtime.run(
      await approval(sessionStore),
    );
    const before = await readRun(sessionStore);
    finish();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const { messages, status } = await readRun(sessionStore);
    expect({ messages, status }).toEqual({ messages: before.messages, status: 'idle' });
    expect(messages.at(-1)).toEqual({ role: 'assistant', content: 'All done.' });
  });
});

it('replays an error that the model can correct without reporting a malfunction', async () => {
  const { sessionStore } = await runSaved([call('unknown_order'), { text: 'Which order?' }]);
  const disk = await sessionStore.diskWhen((_run, steps) => step(steps, 'unknown_order')?.status === 'error');
  const handle = startProcess(disk, { effects: [] }, [{ text: 'Which order?' }]).runtime.run(ASK);
  const errors: unknown[] = [];
  for await (const part of handle.events) if (part.type === 'error') errors.push(part);
  expect((await handle).text).toBe('Which order?');
  expect(errors).toEqual([]);
});

it('works with a run store that keeps the objects it is given', async () => {
  const states = new Map<string, RunState>();
  const journal = new Map<string, StepRecord[]>();
  const runStore: RunStore = {
    getRunState: async (id) => states.get(id) ?? null,
    putRunState: async (state) => void states.set(state.runId, state),
    getSteps: async (id) => [...(journal.get(id) ?? [])],
    appendStep: async (id, record) => void journal.set(id, [...(journal.get(id) ?? []), record]),
    finalizeStep: async (id, key, patch) =>
      void Object.assign(journal.get(id)!.find((record) => record.key === key)!, patch),
    async *listRuns() {},
    deleteRun: async () => {},
  };
  const world: World = { effects: [] };
  const { runtime } = startProcess(new MemoryStore(), world, [call('refund'), { text: 'Done.' }], runStore);
  expect((await runtime.run(ASK)).text).toBe('Done.');
});

describe('a process that takes over a run', () => {
  it.each([
    ['the session store', false],
    ['a store without its own lease transfer', true],
  ])('keeps the other process from starting a tool that it cannot see, with %s', async (_what, plain) => {
    const sessionStore = new MemoryStore();
    const world: World = { effects: [] };
    let answer = () => {};
    const first = startProcess(sessionStore, world, [call('refund'), { text: 'Refunded.' }], undefined, () =>
      new Promise((resolve) => (answer = resolve)));
    const losing = Promise.resolve(first.runtime.run(ASK)).catch((error: Error) => error.name);
    await waitUntil(() => first.calls.length === 1);

    // The first process goes on right after the second one has read the journal.
    const store = runs(sessionStore);
    const runStore = new Proxy(store, {
      get(target, key) {
        if (key === 'transferLease' && plain) return undefined;
        const value = Reflect.get(target, key);
        if (typeof value !== 'function') return value;
        return async (...args: unknown[]) => {
          const result = await value.apply(target, args);
          if (key === 'getSteps') {
            answer();
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          return result;
        };
      },
    });
    // It refunds unless it is shown that this was done, as a real model would.
    const second = startProcess(
      sessionStore,
      world,
      (shown) => (shown.includes('"done":"refund"') ? { text: 'It is refunded.' } : call('refund')),
      runStore,
    );
    expect((await second.runtime.run(HELLO)).text).toBe('It is refunded.');
    await losing;
    expect(world.effects).toEqual(['refund']);
  });

  it('lets the other process finish a tool that is still running, and reply', async () => {
    const sessionStore = new MemoryStore();
    let finish = () => {};
    const world: World = { effects: [], duringCharge: () => new Promise((resolve) => (finish = resolve)) };
    const first = startProcess(sessionStore, world, [call('charge'), { text: 'Charged.' }]);
    const reply = first.runtime.run(ASK);
    await waitUntil(() => world.effects.length === 1);
    const second = startProcess(sessionStore, world, []);
    await expect(Promise.resolve(second.runtime.run(HELLO))).rejects.toBeInstanceOf(UncertainEffectError);
    finish();
    expect((await reply).text).toBe('Charged.');
  });
});
