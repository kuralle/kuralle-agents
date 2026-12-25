import { describe, expect, it } from 'bun:test';
import { createRunContext } from '../../src/runtime/ctx.js';
import { SuspendError } from '../../src/runtime/durable/RunStore.js';
import { recordSignalDelivery } from '../../src/runtime/durable/replay.js';
import { setupDurableHarness } from '../core-durable/helpers.js';

describe('declined approval routing', () => {
  it('returns approved:false on decline and never fires post-approval tool', async () => {
    const chargeSpy = { count: 0 };
    const toolExecutor = {
      execute: async ({ name }: { name: string }) => {
        if (name === 'charge') chargeSpy.count += 1;
        return { charged: true };
      },
    };

    const runAction = async (ctx: Awaited<ReturnType<typeof createRunContext>>) => {
      const decision = await ctx.approve({ title: 'Charge $10?' });
      if (!decision.approved) {
        return { kind: 'handoff', to: 'human', reason: 'declined' };
      }
      await ctx.tool('charge', { amount: 10 });
      return { kind: 'done' };
    };

    const { session, runStore, runState } = await setupDurableHarness('decline-sess', 'decline-run');
    const ctx = await createRunContext({
      session,
      runStore,
      runState,
      steps: [],
      toolExecutor,
      model: {} as import('ai').LanguageModel,
      emit: () => {},
    });

    await expect(runAction(ctx)).rejects.toBeInstanceOf(SuspendError);

    const paused = (await runStore.getRunState(runState.runId))!;
    await recordSignalDelivery(runStore, paused, {
      signalId: 'sig-decline',
      requestId: paused.waitingFor!.requestId,
      name: '__approval',
      actor: { id: 'supervisor', type: 'user' },
      decision: 'deny',
    });

    const resumed = (await runStore.getRunState(runState.runId))!;
    const ctx2 = await createRunContext({
      session,
      runStore,
      runState: resumed,
      steps: await runStore.getSteps(runState.runId),
      toolExecutor,
      model: {} as import('ai').LanguageModel,
      emit: () => {},
    });

    const result = await runAction(ctx2);
    expect(result).toEqual({ kind: 'handoff', to: 'human', reason: 'declined' });
    expect(chargeSpy.count).toBe(0);
  });
});
