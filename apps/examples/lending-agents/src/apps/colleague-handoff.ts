import { defineTool, RecoverableToolError, type AgentConfig, type HandoffResult } from '@kuralle-agents/core';
import { z } from 'zod';

const TOOL_NAME = 'ask_colleague_to_take_over';
const REDIRECTED_KEY = 'handoff_redirected';
const SOMETHING_ELSE =
  'Answer what the customer last wrote. If it truly needs something that no tool covers, call this again.';

/** Allows handing over to a person, and only through the tool below. */
export const HANDOFF_TO_COLLEAGUE = {
  handoffs: ['human'],
  routing: { transferTool: false },
} satisfies Partial<AgentConfig>;

/**
 * Hands the conversation to a person. The agent writes the last message itself. If an output check
 * stops that message, the person still takes over and Kuralle sends `handoffMessage` instead.
 *
 * `handledHere` names subjects the agent can deal with, and what to do about each. The model says
 * what the subject is; code decides whether it needs a person. Describing the same limits in the
 * prompt made the model hand over more, not less.
 *
 * A customer who asks for a person always gets one, and the agent is turned back at most once.
 */
export function createColleagueHandoff(handledHere: Record<string, string>) {
  return {
    [TOOL_NAME]: defineTool({
      name: TOOL_NAME,
      description:
        'Bring in a person to continue this conversation. Once a human agent has handled it and you are resuming, an earlier request for a person is settled: help with what the customer writes now.',
      input: z.object({
        customerAskedForAPerson: z
          .boolean()
          .describe('true if the message they just sent asks, in any words, for a human, a colleague or an escalation'),
        subject: z
          .enum(['risk_of_self_harm', 'legal_matter', 'something_else', ...Object.keys(handledHere)])
          .describe('What this is about. Pick something_else only when no other value fits'),
        reason: z.string().describe('What the colleague needs to know, in one or two sentences'),
        replyToCustomer: z
          .string()
          .describe('Your reply to the customer, in the language and script they just used: respond to what they said in a few words and say that a colleague will continue here'),
      }),
      retryPending: true,
      execute: async ({ customerAskedForAPerson, subject, reason, replyToCustomer }, ctx): Promise<HandoffResult> => {
        const state = ctx!.runState.state;
        const instead = subject === 'something_else' ? SOMETHING_ELSE : handledHere[subject];
        if (instead && !customerAskedForAPerson && !state[REDIRECTED_KEY]) {
          state[REDIRECTED_KEY] = true;
          throw new RecoverableToolError(`Not handed over yet. ${instead}`);
        }
        return { __handoff: true, targetAgentId: 'human', reason, userMessage: replyToCustomer };
      },
    }),
  };
}
