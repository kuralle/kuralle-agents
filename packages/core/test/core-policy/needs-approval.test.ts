import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import { createRunContext } from '../../src/runtime/ctx.js';
import { CoreToolExecutor } from '../../src/tools/effect/index.js';
import { defineTool } from '../../src/tools/effect/defineTool.js';
import { ToolApprovalDeniedError } from '../../src/tools/effect/errors.js';
import { SuspendError } from '../../src/runtime/durable/RunStore.js';
import { recordSignalDelivery } from '../../src/runtime/durable/replay.js';
import { setupDurableHarness } from '../core-durable/helpers.js';

function build(spy: { count: number }) {
  const charge = defineTool({
    name: 'charge',
    description: 'Charge the customer',
    needsApproval: true,
    input: z.object({ amount: z.number() }),
    execute: async () => {
      spy.count += 1;
      return { charged: true };
    },
  });
  return new CoreToolExecutor({ tools: { charge } });
}

describe('needsApproval tool gating', () => {
  it('suspends before a needsApproval tool runs, then runs it exactly once on approval', async () => {
    const spy = { count: 0 };
    const executor = build(spy);
    const { session, runStore, runState } = await setupDurableHarness('na-approve-sess', 'na-approve-run');

    const ctx1 = await createRunContext({
      session,
      runStore,
      runState,
      steps: [],
      toolExecutor: executor,
      model: {} as import('ai').LanguageModel,
      emit: () => {},
    });
    await expect(ctx1.tool('charge', { amount: 10 })).rejects.toBeInstanceOf(SuspendError);

    const paused = (await runStore.getRunState(runState.runId))!;
    expect(paused.status).toBe('paused');
    expect(paused.waitingFor?.signalName).toBe('__approval');
    expect(spy.count).toBe(0);

    await recordSignalDelivery(runStore, paused, {
      signalId: 'sig-na-approve',
      requestId: paused.waitingFor!.requestId,
      name: '__approval',
      actor: { id: 'mgr', type: 'user' },
      decision: 'approve',
    });

    const resumed = (await runStore.getRunState(runState.runId))!;
    const ctx2 = await createRunContext({
      session,
      runStore,
      runState: resumed,
      steps: await runStore.getSteps(runState.runId),
      toolExecutor: executor,
      model: {} as import('ai').LanguageModel,
      emit: () => {},
    });
    const result = await ctx2.tool('charge', { amount: 10 });
    expect(result).toEqual({ charged: true });
    expect(spy.count).toBe(1);
  });

  it('throws ToolApprovalDeniedError and never runs the tool when denied', async () => {
    const spy = { count: 0 };
    const executor = build(spy);
    const { session, runStore, runState } = await setupDurableHarness('na-deny-sess', 'na-deny-run');

    const ctx1 = await createRunContext({
      session,
      runStore,
      runState,
      steps: [],
      toolExecutor: executor,
      model: {} as import('ai').LanguageModel,
      emit: () => {},
    });
    await expect(ctx1.tool('charge', { amount: 10 })).rejects.toBeInstanceOf(SuspendError);

    const paused = (await runStore.getRunState(runState.runId))!;
    await recordSignalDelivery(runStore, paused, {
      signalId: 'sig-na-deny',
      requestId: paused.waitingFor!.requestId,
      name: '__approval',
      actor: { id: 'mgr', type: 'user' },
      decision: 'deny',
    });

    const resumed = (await runStore.getRunState(runState.runId))!;
    const ctx2 = await createRunContext({
      session,
      runStore,
      runState: resumed,
      steps: await runStore.getSteps(runState.runId),
      toolExecutor: executor,
      model: {} as import('ai').LanguageModel,
      emit: () => {},
    });
    await expect(ctx2.tool('charge', { amount: 10 })).rejects.toBeInstanceOf(ToolApprovalDeniedError);
    expect(spy.count).toBe(0);
  });
});
