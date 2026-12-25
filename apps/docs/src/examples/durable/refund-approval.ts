import { openai } from '@ai-sdk/openai';
import { createRuntime, defineAgent, defineProcedure } from '@kuralle-agents/core';
import { z } from 'zod';

const refund = defineProcedure<{ orderId: string; amount: number }>({
  id: 'refund',
  description: 'Refund a customer order',
  stateSchema: z.object({
    orderId: z.string().min(1),
    amount: z.number().positive(),
  }),
  instructions: 'Ask for the order id and the refund amount, then issue the refund.',
  actions: {
    issue: {
      description: 'Issue the refund',
      // The run pauses here until a person approves or denies the call.
      needsApproval: true,
      effect: 'non_idempotent_write',
      completesProcedure: true,
      execute: async ({ state }) => ({ refunded: state.amount, orderId: state.orderId }),
    },
  },
});

const agent = defineAgent({
  id: 'refunds',
  instructions: 'You process customer refund requests.',
  model: openai('gpt-6-luna'),
  procedures: [refund],
});

export const runtime = createRuntime({ agents: [agent], defaultAgentId: 'refunds' });

/** Call this from your own authenticated approval screen. */
export async function decide(sessionId: string, decision: 'approve' | 'deny', approverId: string) {
  // A conversation has one run, and its id is the session id.
  const run = await runtime.getRun(sessionId, sessionId);
  const pending = run?.waitingFor;
  if (!pending) throw new Error('This conversation is not waiting for a decision');

  return runtime.run({
    sessionId,
    signalDelivery: {
      signalId: crypto.randomUUID(),
      requestId: pending.requestId,
      name: pending.signalName,
      decision,
      actor: { id: approverId, type: 'user' },
    },
  });
}
