import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import { createRuntime } from '../../src/runtime/Runtime.js';
import { recoverOrphanedRuns } from '../../src/runtime/durable/sweep.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { defineTool } from '../../src/tools/effect/defineTool.js';
import { defineAgent } from '../../src/types/agentConfig.js';
import type { ToolContext } from '../../src/types/run-context.js';
import { scriptedStreamModel, type ScriptedStep } from '../helpers/scriptedStreamModel.js';

const SESSION = 'wake-recovery';
const WAKE = { reason: 'due_reminder', payload: { loanId: 'L1' } };
const WAKE_NOTE = '[Scheduled wake: due_reminder] Context: {"loanId":"L1"}.';
const CALL_TOOL: ScriptedStep = { tools: [{ name: 'log_contact', input: {} }] };

/** A process: its own runtime and model script over a shared session store. */
function startProcess(sessionStore: MemoryStore, steps: ScriptedStep[], needsApproval = false) {
  const { model, calls } = scriptedStreamModel(steps);
  const seen: Array<ToolContext['wake']> = [];
  const logContact = defineTool({
    name: 'log_contact',
    description: 'Log this contact',
    input: z.object({}),
    needsApproval,
    execute: async (_args, ctx) => {
      seen.push(ctx?.wake);
      return { ok: true };
    },
  });
  const runtime = createRuntime({
    agents: [defineAgent({ id: 'agent', instructions: 'Collect.', model, tools: { log_contact: logContact } })],
    defaultAgentId: 'agent',
    sessionStore,
  });
  return { runtime, calls, seen };
}

/** The store as `kill -9` leaves it while a wake turn waits for the model. */
async function killDuringWake(): Promise<MemoryStore> {
  const sessionStore = new MemoryStore();
  const dying = startProcess(sessionStore, [{ hang: true }]);
  void dying.runtime.run({ sessionId: SESSION, wake: WAKE }).catch(() => undefined);
  while (dying.calls.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
  const disk = new MemoryStore();
  await disk.save({ ...structuredClone((await sessionStore.get(SESSION))!), version: undefined });
  return disk;
}

const afterLeaseExpiry = () => ({ olderThan: Date.now() + 60_000 });

describe('a wake turn that did not finish', () => {
  it('is still a wake turn when another process recovers it after a crash', async () => {
    const next = startProcess(await killDuringWake(), [CALL_TOOL, { text: 'Your EMI is due.' }]);
    const report = await recoverOrphanedRuns(next.runtime, afterLeaseExpiry());

    expect(report.outcomes[0]?.result.text).toBe('Your EMI is due.');
    expect(next.seen).toEqual([WAKE]);
    expect(next.calls[0]?.system).toContain(WAKE_NOTE);
  });

  it('is still a wake turn when it failed and is run again', async () => {
    const sessionStore = new MemoryStore();
    const failing = startProcess(sessionStore, [{ error: new Error('provider overloaded') }]);
    await expect(failing.runtime.run({ sessionId: SESSION, wake: WAKE })).rejects.toThrow('overloaded');

    const next = startProcess(sessionStore, [CALL_TOOL, { text: 'Your EMI is due.' }]);
    await next.runtime.run({ sessionId: SESSION, runId: SESSION });
    expect(next.seen).toEqual([WAKE]);
    expect(next.calls[0]?.system).toContain(WAKE_NOTE);
  });

  it('is still a wake turn when an approval resumes it', async () => {
    const sessionStore = new MemoryStore();
    const paused = startProcess(sessionStore, [CALL_TOOL], true);
    await paused.runtime.run({ sessionId: SESSION, wake: WAKE });
    const pending = (await paused.runtime.getRun(SESSION))!.waitingFor!;

    const next = startProcess(sessionStore, [{ text: 'Your EMI is due.' }], true);
    await next.runtime.run({
      sessionId: SESSION,
      signalDelivery: {
        signalId: 'd1',
        requestId: pending.requestId,
        name: pending.signalName,
        decision: 'approve',
        actor: { id: 'supervisor', type: 'user' },
      },
    });
    expect(next.seen).toEqual([WAKE]);
  });

  it('ends when the user writes instead', async () => {
    const next = startProcess(await killDuringWake(), [CALL_TOOL, { text: 'Hello.' }]);
    await next.runtime.run({ sessionId: SESSION, input: 'Hi' });
    expect(next.seen).toEqual([undefined]);
    expect(next.calls[0]?.system).not.toContain('Scheduled wake');
  });
});

it('a finished wake does not mark a later turn', async () => {
  const { runtime, seen, calls } = startProcess(new MemoryStore(), [
    { text: 'Your EMI is due.' },
    CALL_TOOL,
    { text: 'Done.' },
  ]);
  await runtime.run({ sessionId: SESSION, wake: WAKE });
  await runtime.run({ sessionId: SESSION, runId: SESSION });
  expect(seen).toEqual([undefined]);
  expect(calls[1]?.system).not.toContain('Scheduled wake');
});
