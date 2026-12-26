import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import { createRuntime, type RunOptions } from '../../src/runtime/Runtime.js';
import { SessionRunStore } from '../../src/runtime/durable/SessionRunStore.js';
import { recoverOrphanedRuns } from '../../src/runtime/durable/sweep.js';
import type { RunState } from '../../src/runtime/durable/types.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { UncertainEffectError } from '../../src/tools/effect/errors.js';
import { defineTool } from '../../src/tools/effect/defineTool.js';
import { defineAgent } from '../../src/types/agentConfig.js';
import type { ToolContext } from '../../src/types/run-context.js';
import { scriptedStreamModel, type ScriptedStep } from '../helpers/scriptedStreamModel.js';

const SESSION = 'wake-delivery';
const WAKE = { reason: 'due_reminder', payload: { loanId: 'L1' } };
const REMIND: RunOptions = { sessionId: SESSION, wake: WAKE, idempotencyKey: 'reminder-1' };
const REMINDER = 'Your EMI of 4200 is due.';
const CALL_TOOL: ScriptedStep = { tools: [{ name: 'log_contact', input: {} }] };
const REUSED = 'Input ID already used for another request';

/** Contacts written by the tool, across every process of a test. */
type Contacts = Array<ToolContext['wake']>;

/** A process: its own runtime and model script over a shared session store. */
function startProcess(
  sessionStore: MemoryStore,
  steps: ScriptedStep[],
  contacts: Contacts = [],
  finish: () => Promise<unknown> = async () => ({ ok: true }),
) {
  const { model, calls } = scriptedStreamModel(steps);
  const logContact = defineTool({
    name: 'log_contact',
    description: 'Log this contact',
    input: z.object({}),
    execute: async (_args, ctx) => {
      contacts.push(ctx?.wake);
      return finish();
    },
  });
  const runtime = createRuntime({
    agents: [defineAgent({ id: 'agent', instructions: 'Collect.', model, tools: { log_contact: logContact } })],
    defaultAgentId: 'agent',
    sessionStore,
  });
  return { runtime, calls, contacts };
}

async function readRun(sessionStore: MemoryStore): Promise<RunState> {
  return (await new SessionRunStore(sessionStore, SESSION).getRunState(SESSION))!;
}

/** What `kill -9` leaves behind: the store as it was while the process waited for `reached`. */
async function killWhen(sessionStore: MemoryStore, reached: () => boolean): Promise<MemoryStore> {
  while (!reached()) await new Promise((resolve) => setTimeout(resolve, 1));
  const disk = new MemoryStore();
  await disk.save({ ...structuredClone((await sessionStore.get(SESSION))!), version: undefined });
  return disk;
}

/** A conversation that already has a reply, so the newest message is an old assistant message. */
async function withHistory(): Promise<MemoryStore> {
  const sessionStore = new MemoryStore();
  await startProcess(sessionStore, [{ text: 'Hello.' }]).runtime.run({ sessionId: SESSION, input: 'Hi' });
  return sessionStore;
}

async function killAfterToolCall(sessionStore: MemoryStore, contacts: Contacts): Promise<MemoryStore> {
  const dying = startProcess(sessionStore, [CALL_TOOL, { hang: true }], contacts);
  void dying.runtime.run(REMIND).catch(() => undefined);
  return killWhen(sessionStore, () => dying.calls.length === 2);
}

describe('a wake with an idempotency key', () => {
  it('runs once when it is delivered again after its reply', async () => {
    const sessionStore = await withHistory();
    const { runtime, calls, contacts } = startProcess(sessionStore, [CALL_TOOL, { text: REMINDER }]);
    expect((await runtime.run(REMIND)).text).toBe(REMINDER);
    const { messages } = await readRun(sessionStore);

    expect((await runtime.run(REMIND)).text).toBe(REMINDER);
    expect(calls).toHaveLength(2);
    expect(contacts).toHaveLength(1);
    expect((await readRun(sessionStore)).messages).toEqual(messages);
  });

  it('continues after a crash, without repeating the finished tool call', async () => {
    const contacts: Contacts = [];
    const disk = await killAfterToolCall(await withHistory(), contacts);
    const crashed = await readRun(disk);

    const retry = startProcess(disk, [CALL_TOOL, { text: REMINDER }], contacts);
    expect((await retry.runtime.run(REMIND)).text).toBe(REMINDER);
    expect(contacts).toEqual([WAKE]);
    expect(retry.calls[0]?.system).toContain('[Scheduled wake: due_reminder]');
    const answered = await readRun(disk);
    expect(answered.runEpoch).toBe(crashed.runEpoch);
    expect(answered.messages.filter((message) => message.content === REMINDER)).toHaveLength(1);
  });

  it('continues after a model error, with the same ctx.wake', async () => {
    const sessionStore = await withHistory();
    const failing = startProcess(sessionStore, [{ error: new Error('provider overloaded') }]);
    await expect(failing.runtime.run(REMIND)).rejects.toThrow('provider overloaded');

    const retry = startProcess(sessionStore, [CALL_TOOL, { text: REMINDER }]);
    expect((await retry.runtime.run(REMIND)).text).toBe(REMINDER);
    expect(retry.contacts).toEqual([WAKE]);
  });

  it('returns the reply of an attempt that saved it and then crashed', async () => {
    const disk = await killAfterToolCall(await withHistory(), []);
    const crashed = await readRun(disk);
    crashed.messages.push({ role: 'assistant', content: REMINDER });
    await new SessionRunStore(disk, SESSION).putRunState(crashed);

    const { runtime, calls, contacts } = startProcess(disk, [CALL_TOOL, { text: 'Hello again.' }]);
    expect((await runtime.run(REMIND)).text).toBe(REMINDER);
    expect(calls).toHaveLength(0);
    await runtime.run({ sessionId: SESSION, runId: SESSION });
    expect(contacts).toEqual([undefined]);
  });

  it('returns the reply that orphan recovery produced', async () => {
    const { runtime, calls } = startProcess(await killAfterToolCall(await withHistory(), []), [{ text: REMINDER }]);
    await recoverOrphanedRuns(runtime, { olderThan: Date.now() + 60_000 });
    expect((await runtime.run(REMIND)).text).toBe(REMINDER);
    expect(calls).toHaveLength(1);
  });

  it('does not continue past a tool call whose outcome is unknown', async () => {
    const sessionStore = await withHistory();
    const dying = startProcess(sessionStore, [CALL_TOOL], [], () => new Promise(() => undefined));
    void dying.runtime.run(REMIND).catch(() => undefined);
    const disk = await killWhen(sessionStore, () => dying.contacts.length === 1);

    const retry = startProcess(disk, [{ text: REMINDER }]);
    await expect(retry.runtime.run(REMIND)).rejects.toThrow(UncertainEffectError);
    expect(retry.calls).toHaveLength(0);
  });

  it.each([
    ['answered', async () => {
      const sessionStore = new MemoryStore();
      await startProcess(sessionStore, [{ text: REMINDER }]).runtime.run(REMIND);
      return sessionStore;
    }],
    ['interrupted', async () => killAfterToolCall(new MemoryStore(), [])],
  ])('rejects its key for another request once it is %s', async (_state, arrange) => {
    const { runtime, calls } = startProcess(await arrange(), []);
    const { idempotencyKey } = REMIND;
    for (const other of [
      { wake: { ...WAKE, payload: { loanId: 'L2' } } },
      { wake: { ...WAKE, reason: 'overdue_reminder' } },
      { input: 'Hi' },
    ]) {
      await expect(runtime.run({ sessionId: SESSION, idempotencyKey, ...other })).rejects.toThrow(REUSED);
    }
    expect(calls).toHaveLength(0);
  });

  it('rejects the key of a user message', async () => {
    const { runtime } = startProcess(new MemoryStore(), [{ text: 'Hello.' }]);
    await runtime.run({ sessionId: SESSION, input: 'Hi', idempotencyKey: 'k' });
    await expect(runtime.run({ sessionId: SESSION, wake: WAKE, idempotencyKey: 'k' })).rejects.toThrow(REUSED);
  });

  it('ends when a wake with a new key starts', async () => {
    const disk = await killAfterToolCall(await withHistory(), []);
    const next = { ...WAKE, payload: { loanId: 'L2' } };
    const { runtime, calls, contacts } = startProcess(disk, [CALL_TOOL, { text: 'Your L2 EMI is due.' }]);
    await runtime.run({ sessionId: SESSION, wake: next, idempotencyKey: 'reminder-2' });
    expect(contacts).toEqual([next]);

    expect((await runtime.run(REMIND)).text).toBe('');
    expect(calls).toHaveLength(2);
  });

  it('is not answered with an older reply when it produced none', async () => {
    const { runtime, calls } = startProcess(await withHistory(), [{ text: [''] }]);
    expect((await runtime.run(REMIND)).text).toBe('');
    expect((await runtime.run(REMIND)).text).toBe('');
    expect(calls).toHaveLength(1);
  });
});
