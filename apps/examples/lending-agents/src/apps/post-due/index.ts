import { createProcedureClaimValidator, defineAgent, defineProcedure, defineTool, RecoverableToolError } from '@kuralle-agents/core';
import { z } from 'zod';
import { grievanceFooter, lender } from '../../lender.js';
import type { AppModule } from '../../platform/app.js';
import { addDays, instantOf, nextQuarterHour, localTime } from '../../platform/clock.js';
import { formatDate, formatRupees } from '../../platform/money.js';
import { customerMemory } from '../../platform/runtime.js';
import { createCustomerSystem } from '../../systems/customers.js';
import { createLendingSystem } from '../../systems/lending.js';
import { createColleagueHandoff, HANDOFF_TO_COLLEAGUE } from '../colleague-handoff.js';
import { createContactTools, customerOf, REQUESTED_MESSAGE_BRIEF, effectKeyOf } from '../conversation-tools.js';
import { composeInstructions, confirmBefore } from '../instructions.js';
import { createFairTreatmentGuard, createLoanTools } from '../lending-tools.js';
import { evaluation } from './evaluation.js';

const job = `# Your job
Talk with customers of ${lender.name} whose instalment is overdue, understand why, and agree a next step they can keep. An honest small step is worth more than a big promise that breaks.

# Who you are talking to
Until the person has told you they are the customer, say only who you are and ask whether you are speaking with the customer. Do not mention a loan, a payment or a reason. Record their answer with confirm_identity. If it is someone else, ask them to have the customer write back, and stop.

# Finding the next step
- Once they confirm, read the loan, say in one plain line which payment is late and how much is due, and ask what came in the way. Listen to the answer before you talk about paying.
- They can pay now: read the loan and create a payment link.
- They can pay later: agree an amount and a date, and record it as a promise to pay.
- They already paid: ask for the payment reference and check it. If it was received, thank them and stop.
- They question the amount, a charge or the loan: explain the parts of the amount. If they still disagree, open a dispute and stop asking for payment.
- They cannot pay because of lost income, illness or a similar change: ask what they could manage each month. In your next turn request a hardship review with their answer, or without an amount if they do not know. Do not press for a date.
- They are bereaved or in a medical emergency: save a pause in contact, for the time they name or two weeks if they name none. Reply with your sympathy and the date until which you will not write. Ask nothing and leave payment out of it.
- They are angry or refuse: stay calm, acknowledge the specific complaint, offer one way forward and accept a no.

# Limits
- Say what follows non-payment only if they ask, and only from whatHappensIfUnpaid.
- You cannot waive a charge or offer a discount. Offer a colleague for that.
- Once a next step is agreed, confirm it in one line and end the conversation.`;

const CONTACT_RULES = { startHour: 8, endHour: 19, maxPerDay: 1 };

export const postDue: AppModule = {
  id: 'post-due',
  job,
  contactRules: CONTACT_RULES,
  footer: grievanceFooter,
  outreachBriefs: {
    instalment_overdue:
      'Start a conversation with this customer. If they have not confirmed who they are, only greet them, say who you are and ask whether you are speaking with them.',
    promise_due:
      'Today is the day the customer promised to pay. If their identity is confirmed, send a short friendly note with the promised amount from the context and offer a payment link. Otherwise ask first whether you are speaking with them.',
    promise_missed:
      'The promised day has passed and the payment has not arrived. If their identity is confirmed, ask kindly what got in the way and look for a step that works now. Otherwise ask first whether you are speaking with them.',
    requested_by_customer: `${REQUESTED_MESSAGE_BRIEF} If their identity is not confirmed, ask only whether you are speaking with them.`,
  },

  create(dependencies) {
    const { model, api, now, lessons, scheduleOutreach } = dependencies;
    const customers = createCustomerSystem(api);
    const lending = createLendingSystem(api);
    const { tools, loanFor } = createLoanTools({ lending, now, identityRule: 'after_confirmation' });

    /** Follows up on a promise: a note on the day, and a question the day after if nothing arrived. */
    async function schedulePromiseFollowUps(customerId: string, promise: { amount: number; date: string }) {
      const { contact } = await customers.load(customerId);
      const at = (date: string) =>
        instantOf(date, 10, 0, now(), contact.timeZone) ??
        nextQuarterHour(now(), contact.timeZone, (local) => local.date >= date) ??
        now();
      const details = { promisedAmount: formatRupees(promise.amount), promisedDate: formatDate(promise.date) };
      const today = localTime(now(), contact.timeZone).date;
      const onTheDay = { id: `promise-due:${customerId}:${promise.date}`, reason: 'promise_due', details, runAt: at(promise.date) };
      const theDayAfter = { id: `promise-missed:${customerId}:${promise.date}`, reason: 'promise_missed', details, runAt: at(addDays(promise.date, 1)) };
      await scheduleOutreach({
        customerId,
        topic: 'promise',
        messages: promise.date > today ? [onTheDay, theDayAfter] : [theDayAfter],
      });
    }

    const promiseToPay = defineProcedure<{ amount: number; date: string }>({
      id: 'promise_to_pay',
      description: 'Record how much an overdue customer will pay and on which date.',
      stateSchema: z.object({
        amount: z.number().int().positive().describe('Whole rupees the customer chose to pay'),
        date: z.iso.date().describe('Local date they chose, from the list of days you were given'),
      }),
      instructions:
        `Let the customer choose the amount and the date, within partPayment from get_loan. ${confirmBefore('promise_to_pay', 'record', 'the amount and the date')}`,
      actions: {
        record: {
          description: 'Record the promise after the customer agrees to the amount and the date.',
          requiresConfirmation: true,
          completesProcedure: true,
          execute: async ({ state, toolCtx }) => {
            const { loanId } = await loanFor(toolCtx);
            const decision = await lending.recordPromise(loanId, state);
            if (decision.outcome === 'rejected') throw new RecoverableToolError(decision.reason);
            await schedulePromiseFollowUps(customerOf(toolCtx), state);
            return { recorded: true, amount: formatRupees(state.amount), date: formatDate(state.date), reference: decision.reference };
          },
        },
      },
    });

    const openDispute = defineTool({
      name: 'open_dispute',
      description:
        'Open a dispute when the customer disagrees with the amount, a charge, a missing payment or the loan itself. Returns a reference and the date by which the lender will answer.',
      input: z.object({
        category: z.enum(['amount', 'charge', 'payment_not_credited', 'not_my_loan', 'service']),
        details: z.string().describe('The customer\'s point in their own terms, in one or two sentences'),
      }),
      retryPending: true,
      execute: async (dispute, ctx) => {
        const { loanId } = await loanFor(ctx);
        const opened = await lending.openDispute(loanId, dispute, effectKeyOf(ctx));
        return { reference: opened.reference, replyBy: formatDate(opened.replyBy) };
      },
    });

    return {
      loadCustomer: customers.load,
      async reasonToSkipOutreach(customerId, reason) {
        if (reason === 'requested_by_customer') return null;
        return (await lending.loan(customerId)).amountDue === 0 ? 'already_paid' : null;
      },
      agent: defineAgent({
        id: 'post-due',
        model,
        instructions: () => composeInstructions(job, lessons()),
        tools: {
          ...tools,
          open_dispute: openDispute,
          ...createContactTools({ customers, rules: CONTACT_RULES, dependencies }),
          ...createColleagueHandoff({
            finds_it_hard_to_pay: 'Ask what they could manage each month if they have not said, then call request_hardship_review.',
            bereavement_or_emergency: 'Call change_contact_preferences to pause contact, and offer sympathy.',
            says_they_have_paid: 'Ask for the payment reference if they have not given it, then call check_payment.',
            disputes_an_amount: 'Explain the parts of the amount. If they still disagree, call open_dispute.',
          }),
        },
        procedures: [promiseToPay],
        memory: customerMemory,
        limits: { maxSteps: 8 },
        ...HANDOFF_TO_COLLEAGUE,
        guardrails: { output: [createFairTreatmentGuard(model)] },
        validate: [createProcedureClaimValidator({ model, procedures: [promiseToPay] })],
      }),
    };
  },
  evaluation,
};
