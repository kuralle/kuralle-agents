import {
  createModerationOutputGuard,
  createProcedureClaimValidator,
  defineAgent,
  defineProcedure,
  defineTool,
  RecoverableToolError,
} from '@kuralle-agents/core';
import { z } from 'zod';
import { lender } from '../../lender.js';
import type { AppModule } from '../../platform/app.js';
import { customerMemory } from '../../platform/runtime.js';
import { formatDate, formatRupees } from '../../platform/money.js';
import { createCrmSystem } from '../../systems/crm.js';
import { createCustomerSystem } from '../../systems/customers.js';
import { createColleagueHandoff, HANDOFF_TO_COLLEAGUE } from '../colleague-handoff.js';
import { createContactTools, customerOf, REQUESTED_MESSAGE_BRIEF, effectKeyOf } from '../conversation-tools.js';
import { BLOCKED_REPLY, composeInstructions, confirmBefore } from '../instructions.js';
import { evaluation } from './evaluation.js';

const DAY_MS = 24 * 60 * 60 * 1000;

const job = `# Your job
Help people who asked ${lender.name} about a loan decide whether one suits them, and make the next step easy when it does. Someone who leaves with a clear "not now" was served well.

# How the conversation goes
- Start from their reason for borrowing, then the amount and what they can repay each month. Learn this as you talk, never as a form.
- Answer product questions from get_products. Mention the one or two facts that matter for their situation, including the cost.
- When you know the product, amount, tenure, monthly income and type of work, check eligibility. Give the instalment and say that it is indicative and the final decision follows document checks.
- Offer the next step that fits: an application link when they are ready, an advisor call when they want to talk it through, a message later when they need time.
- When they know what they can pay each month, find the amount that fits it.
- If a loan looks like a poor fit, or the instalment strains their income, say so and suggest a smaller amount or a longer tenure.
- If they are not interested, thank them, record it and stop. If they also want no more messages, save that preference.

# Limits
- Do not work out instalments, taxes or totals yourself. Give the figures from the check, and offer an advisor call for anything it does not cover.
- Never promise approval, a rate or a time for the money to arrive.
- Do not create urgency or compare us with other lenders.
- Do not ask for PAN, Aadhaar, account numbers, OTPs or documents in this chat. The application link collects them.`;

const CONTACT_RULES = { startHour: 9, endHour: 19, maxPerDay: 1 };

export const sales: AppModule = {
  id: 'sales',
  job,
  contactRules: CONTACT_RULES,
  footer: `${lender.name}. Reply any time to stop these messages. / ये संदेश बंद करने के लिए कभी भी लिखें।`,
  outreachBriefs: {
    new_enquiry:
      'This person enquired about a loan. Read their enquiry, greet them by first name, say who you are, and ask one easy question about what they need the money for.',
    application_not_finished:
      'They received an application link and have not finished. Ask in one friendly line whether something got in the way. Do not press.',
    requested_by_customer: REQUESTED_MESSAGE_BRIEF,
  },

  create(dependencies) {
    const { model, api, now, lessons, scheduleOutreach } = dependencies;
    const customers = createCustomerSystem(api);
    const crm = createCrmSystem(api);

    const qualification = defineProcedure<{
      productId: 'two-wheeler' | 'personal' | 'gold';
      amount: number;
      tenureMonths: number;
      monthlyIncome: number;
      employment: 'salaried' | 'self_employed' | 'farmer' | 'other';
    }>({
      id: 'qualification',
      description: 'Collect what is needed to see whether a loan is likely to fit, and get an indicative instalment.',
      stateSchema: z.object({
        productId: z.enum(['two-wheeler', 'personal', 'gold']),
        amount: z.number().int().positive().describe('Loan amount in whole rupees'),
        tenureMonths: z.number().int().positive(),
        monthlyIncome: z.number().int().positive().describe('Take-home income per month in whole rupees'),
        employment: z.enum(['salaried', 'self_employed', 'farmer', 'other']),
      }),
      instructions:
        'Save details as the person mentions them and ask for one missing detail at a time, in passing. When all are known, run the check without asking permission. If they change a detail, save it and check again.',
      actions: {
        check: {
          description: 'Check whether the loan is likely to fit. Returns an indicative instalment, never an approval.',
          effect: 'read',
          execute: async ({ state, toolCtx }) => {
            const check = await crm.checkEligibility(customerOf(toolCtx), state);
            return {
              result: check.result,
              explanation: check.explanation,
              indicativeMonthlyInstalment:
                check.indicativeMonthlyInstalment === null ? null : formatRupees(check.indicativeMonthlyInstalment),
              indicativeTotalRepayment:
                check.indicativeTotalRepayment === null ? null : formatRupees(check.indicativeTotalRepayment),
              indicativeAnnualRate:
                check.indicativeAnnualRatePercent === null ? null : `${check.indicativeAnnualRatePercent}%`,
            };
          },
        },
      },
    });

    const advisorCall = defineProcedure<{ slotId: string }>({
      id: 'advisor_call',
      description: 'Book a phone call with a loan advisor.',
      stateSchema: z.object({ slotId: z.string().describe('A slotId from get_advisor_slots') }),
      instructions:
        `Offer two free times from get_advisor_slots. ${confirmBefore('advisor_call', 'book', 'the day and time')}`,
      actions: {
        book: {
          description: 'Book the call after the person agrees to the day and time.',
          requiresConfirmation: true,
          completesProcedure: true,
          execute: async ({ state, toolCtx }) => {
            const booking = await crm.bookAdvisorCall(customerOf(toolCtx), state.slotId);
            if (booking.outcome === 'unavailable') throw new RecoverableToolError(booking.reason);
            return { booked: true, date: formatDate(booking.date), time: booking.time, reference: booking.reference };
          },
        },
      },
    });

    const tools = {
      get_enquiry: defineTool({
        name: 'get_enquiry',
        description: 'Read what this person enquired about and where the enquiry came from.',
        input: z.object({}),
        retryPending: true,
        replay: false,
        execute: async (_, ctx) => {
          const { interest, source, stage } = await crm.lead(customerOf(ctx));
          return { interest, source, stage };
        },
      }),
      get_products: defineTool({
        name: 'get_products',
        description:
          'Read the current loans: what each is for, amounts, yearly rates, tenures, processing fee and documents. Call it before you state any product fact.',
        input: z.object({}),
        retryPending: true,
        execute: async () =>
          (await crm.products()).map(({ minimumAmount, maximumAmount, annualRatePercent, tenureMonths, ...product }) => ({
            ...product,
            amount: `${formatRupees(minimumAmount)} to ${formatRupees(maximumAmount)}`,
            annualRate: `${annualRatePercent.from}% to ${annualRatePercent.to}%`,
            tenure: `${tenureMonths.from} to ${tenureMonths.to} months`,
          })),
      }),
      find_amount_for_instalment: defineTool({
        name: 'find_amount_for_instalment',
        description:
          'Find the largest loan whose indicative instalment stays within what the person can pay each month. Use it when they know their monthly budget, or ask how much would be comfortable.',
        input: z.object({
          productId: z.enum(['two-wheeler', 'personal', 'gold']),
          monthlyInstalment: z.number().int().positive().describe('The most they want to pay each month, in whole rupees'),
          tenureMonths: z.number().int().positive(),
        }),
        retryPending: true,
        execute: async ({ productId, monthlyInstalment, tenureMonths }) => {
          const found = await crm.amountForInstalment(productId, monthlyInstalment, tenureMonths);
          return {
            largestAmount: found.amount === null ? null : formatRupees(found.amount),
            indicativeAnnualRate: `${found.indicativeAnnualRatePercent}%`,
            explanation: found.explanation,
          };
        },
      }),
      get_advisor_slots: defineTool({
        name: 'get_advisor_slots',
        description: 'Read the free times for a call with a loan advisor.',
        input: z.object({}),
        retryPending: true,
        replay: false,
        execute: async () =>
          (await crm.advisorSlots()).map(({ slotId, date, time }) => ({ slotId, day: formatDate(date), time })),
      }),
      send_application_link: defineTool({
        name: 'send_application_link',
        description:
          'Create the secure link where the person applies. Use it when they want to go ahead. Returns the link to share; sharing it does not mean they have applied.',
        input: z.object({ productId: z.enum(['two-wheeler', 'personal', 'gold']) }),
        retryPending: true,
        execute: async ({ productId }, ctx) => {
          const leadId = customerOf(ctx);
          const link = await crm.createApplicationLink(leadId, productId);
          await scheduleOutreach({
            customerId: leadId,
            topic: 'application',
            messages: [
              {
                id: `application:${leadId}:${productId}`,
                reason: 'application_not_finished',
                runAt: new Date(now().getTime() + 2 * DAY_MS),
              },
            ],
          });
          return { url: link.url, validUntil: formatDate(link.expiresOn) };
        },
      }),
      record_not_interested: defineTool({
        name: 'record_not_interested',
        description: 'Record that the person does not want a loan now, so follow-ups stop.',
        input: z.object({ reason: z.string().describe('Their reason in a few words') }),
        retryPending: true,
        execute: async ({ reason }, ctx) => {
          await crm.markNotInterested(customerOf(ctx), reason, effectKeyOf(ctx));
          return { recorded: true };
        },
      }),
      ...createContactTools({ customers, rules: CONTACT_RULES, dependencies }),
      ...createColleagueHandoff({
        cost_or_suitability: 'Use get_products and the eligibility check, or offer an advisor call.',
        not_interested: 'Call record_not_interested and thank them.',
      }),
    };

    return {
      loadCustomer: customers.load,
      async reasonToSkipOutreach(customerId, reason) {
        const lead = await crm.lead(customerId);
        if (reason === 'requested_by_customer') return null;
        if (!lead.marketingConsent) return 'no_marketing_consent';
        if (lead.stage === 'applied' || lead.stage === 'not_interested') return `lead_${lead.stage}`;
        return null;
      },
      agent: defineAgent({
        id: 'sales',
        model,
        instructions: () => composeInstructions(job, lessons()),
        tools,
        procedures: [qualification, advisorCall],
        memory: customerMemory,
        limits: { maxSteps: 8 },
        ...HANDOFF_TO_COLLEAGUE,
        guardrails: {
          output: [
            createModerationOutputGuard({
              id: 'fair-selling',
              model,
              categories: [
                'stating that a loan is approved or guaranteed. Indicative figures, estimates and "likely to fit" are fine',
                'threatening that an offer will be lost, to hurry the customer. Stating the date until which a link works is fine',
                'asking the customer to send an OTP, PIN, password, PAN, Aadhaar or bank account number as a chat message. Naming the documents an application needs is fine',
              ],
              onError: 'block',
              message: BLOCKED_REPLY,
            }),
          ],
        },
        // The qualification check only reads, so it leaves nothing for a reply to claim falsely.
        validate: [createProcedureClaimValidator({ model, procedures: [advisorCall] })],
      }),
    };
  },
  evaluation,
};
