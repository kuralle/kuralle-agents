import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { SessionRunStore } from '../../src/runtime/durable/SessionRunStore.js';
import { recoverOrphanedRuns } from '../../src/runtime/durable/sweep.js';
import type { RunState } from '../../src/runtime/durable/types.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { UncertainEffectError } from '../../src/tools/effect/errors.js';
import { defineTool } from '../../src/tools/effect/defineTool.js';
import { defineAgent } from '../../src/types/agentConfig.js';
import { scriptedStreamModel, type ScriptedStep } from '../helpers/scriptedStreamModel.js';

const SESSION = 'delivery-retry';
const KEY = 'wamid-1';
const ASK = { sessionId: SESSION, input: 'What do I owe?', idempotencyKey: KEY };

/** A process: its own runtime and model script over a shared session store. */
function startProcess(
  sessionStore: MemoryStore,
  steps: ScriptedStep[],
  execute: () => Promise<unknown> = async () => ({ due: 4200 }),
) {
  const { model, calls } = scriptedStreamModel(steps);
  const balance = defineTool({
    name: 'balance',
    description: 'Read the balance',
    input: z.object({}),
    execute,
  });
  const runtime = createRuntime({
    agents: [defineAgent({ id: 'agent', instructions: 'Help.', model, tools: { balance } })],
    defaultAgentId: 'agent',
    sessionStore,
  });
  return { runtime, calls };
}

async function readRun(sessionStore: MemoryStore): Promise<RunState> {
  return (await new SessionRunStore(sessionStore, SESSION).getRunState(SESSION))!;
}

const userMessages = (run: RunState) => run.messages.filter((message) => message.role === 'user');

/** What `kill -9` leaves behind: the store as it was while the process waited for `reached`. */
async function killWhen(sessionStore: MemoryStore, reached: () => boolean): Promise<MemoryStore> {
  while (!reached()) await new Promise((resolve) => setTimeout(resolve, 1));
  const disk = new MemoryStore();
  await disk.save({ ...structuredClone((await sessionStore.get(SESSION))!), version: undefined });
  return disk;
}

/** Answers once with the balance tool, then dies while it waits for the second model step. */
async function killAfterToolCall(execute: () => Promise<unknown>): Promise<MemoryStore> {
  const sessionStore = new MemoryStore();
  const dying = startProcess(
    sessionStore,
    [{ tools: [{ name: 'balance', input: {} }] }, { hang: true }],
    execute,
  );
  void dying.runtime.run(ASK).catch(() => undefined);
  return killWhen(sessionStore, () => dying.calls.length === 2);
}

describe('retry of an idempotency key', () => {
  it('answers after a transient model error, with the user message stored once', async () => {
    const sessionStore = new MemoryStore();
    const failing = startProcess(sessionStore, [{ error: new Error('provider overloaded') }]);
    await expect(failing.runtime.run(ASK)).rejects.toThrow('provider overloaded');

    const retry = startProcess(sessionStore, [{ text: 'You owe 4200.' }]);
    expect((await retry.runtime.run(ASK)).text).toBe('You owe 4200.');
    expect(userMessages(await readRun(sessionStore))).toHaveLength(1);
  });

  it('replays the finished tool call and answers after a kill -9', async () => {
    let reads = 0;
    const disk = await killAfterToolCall(async () => ({ due: 4200, read: ++reads }));
    const crashed = await readRun(disk);
    expect(crashed.status).toBe('running');
    expect(crashed.pendingDelivery?.key).toBe(KEY);

    // The model already asked for the balance, so it is only asked what comes next.
    const retry = startProcess(disk, [{ text: 'You owe 4200.' }], async () => ({
      due: 0,
      read: ++reads,
    }));
    expect((await retry.runtime.run(ASK)).text).toBe('You owe 4200.');
    expect(retry.calls[0]?.prompt).toContain('"due":4200');
    expect(reads).toBe(1);
    expect(userMessages(await readRun(disk))).toHaveLength(1);
  });

  it('answers for a run saved before pendingDelivery existed', async () => {
    const disk = await killAfterToolCall(async () => ({ due: 4200 }));
    const legacyStore = new SessionRunStore(disk, SESSION);
    const legacy = await readRun(disk);
    delete legacy.pendingDelivery;
    await legacyStore.putRunState(legacy);

    const retry = startProcess(disk, [{ text: 'You owe 4200.' }]);
    expect((await retry.runtime.run(ASK)).text).toBe('You owe 4200.');
    expect(userMessages(await readRun(disk))).toHaveLength(1);
  });

  it('does not continue past a tool call whose outcome is unknown', async () => {
    const sessionStore = new MemoryStore();
    let started = false;
    const dying = startProcess(
      sessionStore,
      [{ tools: [{ name: 'balance', input: {} }] }],
      () => {
        started = true;
        return new Promise(() => undefined);
      },
    );
    void dying.runtime.run(ASK).catch(() => undefined);
    const disk = await killWhen(sessionStore, () => started);

    const retry = startProcess(disk, [{ text: 'You owe 4200.' }]);
    await expect(retry.runtime.run(ASK)).rejects.toThrow(UncertainEffectError);
    expect(retry.calls).toHaveLength(0);
  });

  it('returns the stored reply of a finished turn without calling the model', async () => {
    const sessionStore = new MemoryStore();
    const { runtime, calls } = startProcess(sessionStore, [{ text: 'You owe 4200.' }]);
    await runtime.run(ASK);
    expect((await runtime.run(ASK)).text).toBe('You owe 4200.');
    expect(calls).toHaveLength(1);
  });

  it('returns the reply that orphan recovery produced', async () => {
    const disk = await killAfterToolCall(async () => ({ due: 4200 }));
    const crashed = await readRun(disk);
    crashed.leaseExpiresAt = Date.now() - 1;
    await new SessionRunStore(disk, SESSION).putRunState(crashed);

    const { runtime, calls } = startProcess(disk, [{ text: 'You owe 4200.' }]);
    await recoverOrphanedRuns(runtime);
    expect((await runtime.run(ASK)).text).toBe('You owe 4200.');
    expect(calls).toHaveLength(1);
  });

  it.each([
    ['answered', async () => {
      const sessionStore = new MemoryStore();
      await startProcess(sessionStore, [{ text: 'You owe 4200.' }]).runtime.run(ASK);
      return sessionStore;
    }],
    ['interrupted', () => killAfterToolCall(async () => ({ due: 4200 }))],
  ])('rejects another payload under the key of an %s delivery', async (_state, arrange) => {
    const { runtime, calls } = startProcess(await arrange(), []);
    await expect(runtime.run({ ...ASK, input: 'Close my loan' })).rejects.toThrow(
      'Input ID already used for another request',
    );
    expect(calls).toHaveLength(0);
  });
});
