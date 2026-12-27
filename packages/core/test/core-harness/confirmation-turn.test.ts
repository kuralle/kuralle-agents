import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import { createRuntime, type RunOptions } from '../../src/runtime/Runtime.js';
import type { LanguageModel } from 'ai';
import type { ConfirmationCheck, ConfirmationRequest } from '../../src/harness/confirmation.js';
import { mockV3GenerateObjectModel } from '../helpers/mockLanguageModelV3Results.js';
import { defineProcedure } from '../../src/harness/procedure.js';
import { SessionRunStore } from '../../src/runtime/durable/SessionRunStore.js';
import { recoverOrphanedRuns } from '../../src/runtime/durable/sweep.js';
import { MemoryStore } from '../../src/session/stores/MemoryStore.js';
import { defineAgent } from '../../src/types/agentConfig.js';
import { scriptedStreamModel, type ScriptedStep } from '../helpers/scriptedStreamModel.js';
import { waitUntil } from '../helpers/waitUntil.js';

const SESSION = 'confirmation';
const UPDATE: ScriptedStep = { tools: [{ name: 'payment__update', input: { amount: 4200 } }] };
const SUMMARY: ScriptedStep = { text: 'I will charge 4200. Shall I go ahead?' };
const PAY: ScriptedStep = { tools: [{ name: 'payment__pay', input: {} }] };
const HANDOFF: ScriptedStep = {
  tools: [{ name: 'transfer_to_agent', input: { targetAgentId: 'cashier', reason: 'payment' } }],
};

/** Stands in for the control model. */
const saysYes: ConfirmationCheck = async ({ reply }) => reply.includes('yes');

function startProcess(
  sessionStore: MemoryStore,
  charged: number[],
  steps: ScriptedStep[],
  options: { needsApproval?: boolean; confirmationCheck?: ConfirmationCheck; controlModel?: LanguageModel } = {},
) {
  const { confirmationCheck = saysYes, needsApproval, controlModel } = options;
  const { model, calls } = scriptedStreamModel(steps);
  const payment = defineProcedure({
    id: 'payment',
    description: 'Take a payment',
    stateSchema: z.object({ amount: z.number() }),
    instructions: 'Read the amount back and charge it after the customer agrees.',
    actions: {
      pay: {
        description: 'Charge the card',
        requiresConfirmation: true,
        needsApproval,
        effect: 'non_idempotent_write',
        execute: async ({ state }) => {
          charged.push(state.amount as number);
          return { ok: true };
        },
      },
    },
  });
  const agent = { instructions: 'Help.', model, controlModel, procedures: [payment] };
  const runtime = createRuntime({
    agents: [
      defineAgent({ id: 'agent', ...agent, handoffs: ['cashier'] }),
      defineAgent({ id: 'cashier', ...agent }),
    ],
    defaultAgentId: 'agent',
    sessionStore,
    confirmationCheck: controlModel ? undefined : confirmationCheck,
  });
  const turn = (options: Partial<RunOptions>) => runtime.run({ sessionId: SESSION, ...options });
  return { runtime, turn, calls };
}

/** The customer gave the amount and was asked to confirm it. */
async function askedToConfirm() {
  const sessionStore = new MemoryStore();
  const charged: number[] = [];
  await startProcess(sessionStore, charged, [UPDATE, SUMMARY]).turn({ input: 'I want to pay 4200' });
  return { sessionStore, charged };
}

describe('an action that needs confirmation', () => {
  it.each([
    ['a reply', { input: 'yes' }],
    ['a reply in the history the caller sends', { historyDelta: [{ role: 'user', content: 'yes' }] }],
  ] as Array<[string, Partial<RunOptions>]>)('runs after %s', async (_what, options) => {
    const { sessionStore, charged } = await askedToConfirm();
    await startProcess(sessionStore, charged, [PAY, { text: 'Paid.' }]).turn(options);
    expect(charged).toEqual([4200]);
  });

  it.each([
    ['a scheduled wake', { wake: { reason: 'payment reminder' } }],
    ['a run without input', {}],
  ] as Array<[string, Partial<RunOptions>]>)('does not run after %s', async (_what, options) => {
    const { sessionStore, charged } = await askedToConfirm();
    const silent = startProcess(sessionStore, charged, [PAY, SUMMARY]);
    await silent.turn(options);
    expect(charged).toEqual([]);
    expect(silent.calls).toHaveLength(2);

    await startProcess(sessionStore, charged, [PAY, { text: 'Paid.' }]).turn({ input: 'yes' });
    expect(charged).toEqual([4200]);
  });

  it.each([
    ['a scheduled wake', { wake: { reason: 'payment reminder' } }],
    ['a run without input', {}],
  ] as Array<[string, Partial<RunOptions>]>)(
    'does not run after %s, when the customer agreed earlier and was already answered',
    async (_what, options) => {
      const { sessionStore, charged } = await askedToConfirm();
      const { turn } = startProcess(sessionStore, charged, [{ text: 'Noted.' }, PAY, SUMMARY]);
      await turn({ input: 'yes' });
      await turn(options);
      expect(charged).toEqual([]);
    },
  );

  it('does not run after a reply about something else, and runs once the customer agrees', async () => {
    const { sessionStore, charged } = await askedToConfirm();
    const { turn, calls } = startProcess(sessionStore, charged, [PAY, SUMMARY, PAY, { text: 'Paid.' }]);
    await turn({ input: 'Do you open on Sunday?' });
    expect(charged).toEqual([]);
    expect(calls[1]?.prompt).toContain('does not clearly agree');
    await turn({ input: 'yes' });
    expect(charged).toEqual([4200]);
  });

  it('still counts the reply when the agent writes something before it calls the action', async () => {
    const { sessionStore, charged } = await askedToConfirm();
    const { turn } = startProcess(sessionStore, charged, [
      { text: 'One moment.', tools: [{ name: 'payment__update', input: { amount: 4200 } }] },
      { text: 'Charging now.', ...PAY },
      { text: 'Paid.' },
    ]);
    await turn({ input: 'yes' });
    expect(charged).toEqual([4200]);
  });

  it('checks the reply against what the agent asked and the values it will use', async () => {
    const { sessionStore, charged } = await askedToConfirm();
    const requests: ConfirmationRequest[] = [];
    await startProcess(sessionStore, charged, [PAY, { text: 'Paid.' }], {
      confirmationCheck: async (request) => requests.push(request) > 0,
    }).turn({ input: 'yes' });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      asked: 'I will charge 4200. Shall I go ahead?',
      reply: 'yes',
      procedureId: 'payment',
      actionName: 'pay',
      state: { amount: 4200 },
    });
  });

  it.each([
    ['agrees', [4200]],
    ['does_not_agree', []],
    ['unclear', []],
  ])('asks the control model by default, and follows "%s"', async (verdict, expected) => {
    const { sessionStore, charged } = await askedToConfirm();
    const controlModel = mockV3GenerateObjectModel(async () => ({ object: { meaning: 'What the customer means.', verdict } }));
    await startProcess(sessionStore, charged, [PAY, { text: 'Next.' }], { controlModel }).turn({
      input: 'හරි',
    });
    expect(charged).toEqual(expected);
  });

  it('does not run when the reply cannot be checked', async () => {
    const { sessionStore, charged } = await askedToConfirm();
    await startProcess(sessionStore, charged, [PAY, { text: 'Please try again.' }], {
      confirmationCheck: async () => {
        throw new Error('control model is down');
      },
    }).turn({ input: 'yes' });
    expect(charged).toEqual([]);
  });

  describe('and an approval', () => {
    const approved = { needsApproval: true };

    it('is not sent for approval before the customer agrees', async () => {
      const { sessionStore, charged } = await askedToConfirm();
      const { runtime, turn } = startProcess(sessionStore, charged, [PAY, SUMMARY], approved);
      await turn({ input: 'Do you open on Sunday?' });
      const run = await runtime.getRunStore(SESSION).getRunState(SESSION);
      expect(run?.waitingFor).toBeUndefined();
    });

    it.each([
      ['runs when the customer only asked something meanwhile', [{ text: 'Soon.' }], [4200]],
      ['does not run when the amount changed meanwhile', [
        { tools: [{ name: 'payment__update', input: { amount: 9000 } }] },
        { text: 'Changed to 9000.' },
      ], []],
    ] as Array<[string, ScriptedStep[], number[]]>)('%s', async (_what, meanwhile, expected) => {
      const { sessionStore, charged } = await askedToConfirm();
      const steps = [PAY, ...meanwhile, { text: 'Done.' }];
      const { runtime, turn } = startProcess(sessionStore, charged, steps, approved);
      await turn({ input: 'yes' });
      await turn({ input: 'Hello?' });
      const { waitingFor } = (await runtime.getRunStore(SESSION).getRunState(SESSION))!;
      await turn({
        signalDelivery: {
          signalId: 'decision',
          requestId: waitingFor!.requestId,
          name: waitingFor!.signalName,
          decision: 'approve',
          actor: { id: 'supervisor', type: 'user' },
        },
      });
      expect(charged).toEqual(expected);
    });
  });

  it('does not run in the turn that collected the amount, also after a handoff', async () => {
    const charged: number[] = [];
    const { turn } = startProcess(new MemoryStore(), charged, [UPDATE, HANDOFF, PAY, SUMMARY]);
    await turn({ input: 'I want to pay 4200' });
    expect(charged).toEqual([]);
  });

  it.each(['crashed before the summary', 'crashed after the reply'])(
    'counts the messages of the customer, not the attempts, when a turn %s',
    async (when) => {
      const replied = when.includes('reply');
      const live = replied ? await askedToConfirm() : { sessionStore: new MemoryStore(), charged: [] };
      const before = replied ? [] : [UPDATE];
      const dying = startProcess(live.sessionStore, live.charged, [...before, { hang: true }]);
      void dying.turn({ input: replied ? 'yes' : 'I want to pay 4200' }).catch(() => undefined);
      await waitUntil(() => dying.calls.length > before.length);

      const disk = new MemoryStore();
      const saved = (await live.sessionStore.get(SESSION))!;
      await disk.save({ ...structuredClone(saved), version: undefined });
      const runs = new SessionRunStore(disk, SESSION);
      await runs.putRunState({ ...(await runs.getRunState(SESSION))!, leaseExpiresAt: Date.now() - 1 });

      const next = startProcess(disk, live.charged, [PAY, { text: 'Next.' }]);
      expect((await recoverOrphanedRuns(next.runtime)).recovered).toHaveLength(1);
      expect(live.charged).toEqual(replied ? [4200] : []);
    },
  );
});
