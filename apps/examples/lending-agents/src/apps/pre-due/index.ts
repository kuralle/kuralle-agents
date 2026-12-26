import { createProcedureClaimValidator, defineAgent, defineProcedure, RecoverableToolError } from '@kuralle-agents/core';
import { z } from 'zod';
import { grievanceFooter, lender } from '../../lender.js';
import type { AppModule } from '../../platform/app.js';
import { customerMemory } from '../../platform/runtime.js';
import { createCustomerSystem } from '../../systems/customers.js';
import { createLendingSystem } from '../../systems/lending.js';
import { createColleagueHandoff, HANDOFF_TO_COLLEAGUE } from '../colleague-handoff.js';
import { createContactTools, REQUESTED_MESSAGE_BRIEF } from '../conversation-tools.js';
import { composeInstructions, confirmBefore } from '../instructions.js';
import { createFairTreatmentGuard, createLoanTools } from '../lending-tools.js';
import { evaluation } from './evaluation.js';

const job = `# Your job
Help customers of ${lender.name} pay their next instalment on time, or find trouble early enough to do something about it. The payment is not late. This is a courtesy, so be light about it.

# What good looks like
- The customer knows the amount and the date, and has an easy way to pay if they want one.
- If autopay is active, they only need enough balance on the day. Do not push a payment link.
- If they will pay later, believe them and leave it there. Offer a reminder at a time they choose.
- If the date does not suit their salary, offer the due day options. If money is tight, ask what changed and what they could manage. In your next turn request a hardship review, before the payment is missed.
- When their question is settled, close warmly and stop. Do not ask whether they need anything else.

# Limits
- If someone other than the customer replies, record it and say nothing about the loan.
- You cannot waive, lower or postpone an amount. The hardship review and the due day change are the two routes.`;

const CONTACT_RULES = { startHour: 8, endHour: 19, maxPerDay: 1 };

export const preDue: AppModule = {
  id: 'pre-due',
  job,
  contactRules: CONTACT_RULES,
  footer: grievanceFooter,
  outreachBriefs: {
    upcoming_instalment:
      'An instalment is coming up. Read the loan, greet the customer by first name, say who you are, and give the amount and date in one friendly message.',
    due_today:
      'An instalment is due today. Read the loan and send one short, friendly note with the amount. Offer a payment link unless autopay is active.',
    requested_by_customer: REQUESTED_MESSAGE_BRIEF,
  },

  create(dependencies) {
    const { model, api, now, lessons } = dependencies;
    const customers = createCustomerSystem(api);
    const lending = createLendingSystem(api);
    const { tools, loanFor } = createLoanTools({ lending, now, identityRule: 'unless_someone_else' });

    const dueDayChange = defineProcedure<{ day: number }>({
      id: 'due_day_change',
      description: 'Move the monthly due day to one that suits the customer, for example after their salary arrives.',
      stateSchema: z.object({ day: z.number().int().min(1).max(28).describe('New day of the month') }),
      instructions:
        `Offer only the due day options from get_loan. ${confirmBefore('due_day_change', 'confirm', 'the new day, that it applies from the next instalment and that the current one stays as it is,')}`,
      actions: {
        confirm: {
          description: 'Change the due day after the customer agrees.',
          requiresConfirmation: true,
          completesProcedure: true,
          execute: async ({ state, toolCtx }) => {
            const { loanId } = await loanFor(toolCtx);
            const decision = await lending.changeDueDay(loanId, state.day);
            if (decision.outcome === 'rejected') throw new RecoverableToolError(decision.reason);
            return { changed: true, day: state.day, reference: decision.reference };
          },
        },
      },
    });

    return {
      loadCustomer: customers.load,
      async reasonToSkipOutreach(customerId, reason) {
        if (reason === 'requested_by_customer') return null;
        return (await lending.loan(customerId)).amountDue === 0 ? 'already_paid' : null;
      },
      agent: defineAgent({
        id: 'pre-due',
        model,
        instructions: () => composeInstructions(job, lessons()),
        tools: {
          ...tools,
          ...createContactTools({ customers, rules: CONTACT_RULES, dependencies }),
          ...createColleagueHandoff({
            finds_it_hard_to_pay: 'Ask what they could manage each month if they have not said, then call request_hardship_review.',
            bereavement_or_emergency: 'Call change_contact_preferences to pause contact, and offer sympathy.',
            says_they_have_paid: 'Ask for the payment reference if they have not given it, then call check_payment.',
            due_date_does_not_suit: 'Offer the due day options from get_loan.',
          }),
        },
        procedures: [dueDayChange],
        memory: customerMemory,
        limits: { maxSteps: 8 },
        ...HANDOFF_TO_COLLEAGUE,
        guardrails: { output: [createFairTreatmentGuard(model)] },
        validate: [createProcedureClaimValidator({ model, procedures: [dueDayChange] })],
      }),
    };
  },
  evaluation,
};
