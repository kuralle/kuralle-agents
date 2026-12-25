import { defineTool, type FinalResult, type ToolContext } from '@kuralle-agents/core';
import { z } from 'zod';
import { describePayment } from './account.js';
import type { LendingBackend } from './backend.js';
import { addIstDays, istDateString } from './contact-policy.js';
import { conversationIdFrom } from './session.js';
import {
  GENERIC_VERIFY_FAILURE,
  VERIFY_LOCKED,
  VERIFY_REQUIRED,
  formatPaise,
  hasAtMostTwoDecimals,
  isIsoDate,
  rupeesToPaise,
  type Clock,
  type Conversation,
  type HardshipKind,
} from './types.js';

const MAX_FOLLOW_UP_DAYS = 90;
/** Illustrative only: the share of spare monthly income an instalment may take. */
const AFFORDABLE_SHARE = 0.4;

type Refusal = { ok: false; reason: string };

/** Ends this agent's turn without a reply. The service then lets the right agent answer. */
const CHANGE_DESK: FinalResult = { type: 'final', text: '' };

/** The loan behind this chat, or a refusal. Every account tool goes through here. */
export async function requireAccount(
  backend: LendingBackend,
  ctx?: ToolContext,
): Promise<Refusal | { ok: true; conversation: Conversation; loanId: string }> {
  const conversation = await backend.getConversation(conversationIdFrom(ctx));
  if (!conversation?.verified || !conversation.loanId) return { ok: false, reason: VERIFY_REQUIRED };
  return { ok: true, conversation, loanId: conversation.loanId };
}

/** Safe for whoever is holding the phone: nothing here reads or reveals an account. */
function buildAnyoneTools(backend: LendingBackend, clock: Clock) {
  const now = () => clock().toISOString();

  return {
    report_hardship: defineTool({
      name: 'report_hardship',
      description:
        'Pause our messages and tell a colleague, when there is a bereavement, illness or another hard time. Anyone on this number may ask.',
      input: z.object({
        kind: z.enum(['bereavement', 'medical', 'job_loss', 'family_event', 'other']),
        details: z.string().min(3).max(1000),
      }),
      execute: async ({ kind, details }, ctx) => {
        const days = hardshipPauseDays(kind);
        const opened = await backend.reportHardship({
          conversationId: conversationIdFrom(ctx),
          kind,
          details,
          pausedUntil: new Date(`${addIstDays(clock(), days)}T23:59:59+05:30`).toISOString(),
          createdAt: now(),
        });
        return { ok: true, pausedDays: days, caseId: opened.id };
      },
    }),
    stop_contact: defineTool({
      name: 'stop_contact',
      description: 'Stop every message we start to this number, for good. Nothing starts them again unless the customer asks a colleague for that. We still answer if they write.',
      input: z.object({}),
      execute: async (_input, ctx) => {
        const opened = await backend.stopContact({ conversationId: conversationIdFrom(ctx), createdAt: now() });
        return { ok: true, stopped: true, caseId: opened.id };
      },
    }),
    request_human: defineTool({
      name: 'request_human',
      description: 'Ask a colleague to take this up. Returns a case id the person can quote.',
      input: z.object({ reason: z.string().min(3).max(1000) }),
      execute: async ({ reason }, ctx) => {
        const opened = await backend.requestHuman({
          conversationId: conversationIdFrom(ctx),
          reason,
          createdAt: now(),
        });
        return { ok: true, caseId: opened.id };
      },
    }),
  };
}

const avoidedHours = {
  avoidFromHour: z.number().int().min(0).max(23).optional().describe('Start of the hours to avoid, 0-23, India time.'),
  avoidToHour: z.number().int().min(0).max(23).optional().describe('End of the hours to avoid, 0-23, India time.'),
};

async function avoidHours(
  backend: LendingBackend,
  conversationId: string,
  input: { avoidFromHour?: number; avoidToHour?: number },
): Promise<Refusal | { ok: true; avoidFromHour: number; avoidToHour: number }> {
  const { avoidFromHour, avoidToHour } = input;
  if (avoidFromHour === undefined || avoidToHour === undefined || avoidFromHour === avoidToHour) {
    return {
      ok: false,
      reason:
        'Nothing was saved. Both a start and an end hour are needed, and they must differ. Ask for the missing one. To stop all messages use stop_contact.',
    };
  }
  await backend.setContactPreference({ conversationId, avoidFromHour, avoidToHour });
  return { ok: true, avoidFromHour, avoidToHour };
}

function buildAvoidHoursTool(backend: LendingBackend) {
  return defineTool({
    name: 'set_contact_preference',
    description: 'Save the hours of the day when we must not message this number.',
    input: z.object(avoidedHours),
    execute: async (input, ctx) => avoidHours(backend, conversationIdFrom(ctx), input),
  });
}

function buildWrongPersonTool(backend: LendingBackend, clock: Clock, changesDesk: boolean) {
  return defineTool({
    name: 'report_wrong_person',
    description: 'The person here is not the account holder. Stops our messages to this number for good, unless a colleague finds that it was a mistake.',
    input: z.object({}),
    execute: async (_input, ctx) => {
      const opened = await backend.reportWrongPerson({
        conversationId: conversationIdFrom(ctx),
        createdAt: clock().toISOString(),
      });
      return { ok: true, stopped: true, caseId: opened.id, ...(changesDesk ? CHANGE_DESK : {}) };
    },
  });
}

/** Tools for an unconfirmed reader. Names, descriptions and results say nothing about a loan. */
export function buildFrontDeskTools(backend: LendingBackend, clock: Clock) {
  return {
    ...buildAnyoneTools(backend, clock),
    report_wrong_person: buildWrongPersonTool(backend, clock, false),
    set_contact_preference: buildAvoidHoursTool(backend),
    verify_identity: defineTool({
      name: 'verify_identity',
      description: "Check the account holder's year of birth and the last four digits of the account number.",
      input: z.object({
        yearOfBirth: z.number().int().min(1900).max(2100),
        accountLast4: z
          .string()
          .length(4)
          .refine((value) => [...value].every((char) => char >= '0' && char <= '9'), 'Use four digits.'),
      }),
      execute: async ({ yearOfBirth, accountLast4 }, ctx) => {
        const result = await backend.verifyIdentity({
          conversationId: conversationIdFrom(ctx),
          yearOfBirth,
          accountLast4,
          verifiedAt: clock().toISOString(),
        });
        if (result.ok) return { ok: true, ...CHANGE_DESK };
        return { ok: false, reason: result.locked ? VERIFY_LOCKED : GENERIC_VERIFY_FAILURE };
      },
    }),
  };
}

export function buildAccountTools(backend: LendingBackend, clock: Clock) {
  const today = () => istDateString(clock());

  return {
    ...buildAnyoneTools(backend, clock),
    report_wrong_person: buildWrongPersonTool(backend, clock, true),
    check_payment: defineTool({
      name: 'check_payment',
      description:
        'Look up a payment the customer says they made. If their reference is not in our records, it is passed to a colleague to trace.',
      input: z.object({
        reference: z.string().trim().min(1).max(80).optional().describe('The reference or UTR the customer gave.'),
      }),
      execute: async ({ reference }, ctx) => {
        const gate = await requireAccount(backend, ctx);
        if (!gate.ok) return gate;
        const payments = await backend.listPayments(gate.loanId);
        const wanted = reference?.toUpperCase();
        const match = wanted && payments.find((payment) => payment.reference.toUpperCase() === wanted);
        if (match) return { ok: true, found: true, payment: describePayment(match) };
        const recordedPayments = payments.map(describePayment);
        if (!wanted) return { ok: true, found: false, recordedPayments, next: 'Ask for the payment reference.' };
        const claim = await backend.recordPaymentClaim({
          conversationId: gate.conversation.id,
          loanId: gate.loanId,
          reference: wanted,
          claimedAt: clock().toISOString(),
        });
        return { ok: true, found: false, recordedPayments, sentForTracing: true, caseId: claim.caseId };
      },
    }),
    send_payment_link: defineTool({
      name: 'send_payment_link',
      description: 'A link to pay the current amount due.',
      input: z.object({}),
      execute: async (_input, ctx) => {
        const gate = await requireAccount(backend, ctx);
        if (!gate.ok) return gate;
        const account = await backend.getAccount(gate.loanId, today());
        if (!account || account.amountDuePaise <= 0) return { ok: false, reason: 'Nothing is due now.' };
        const url = await backend.paymentLink({
          conversationId: gate.conversation.id,
          amountPaise: account.amountDuePaise,
          createdAt: clock().toISOString(),
        });
        return { ok: true, url, amount: formatPaise(account.amountDuePaise) };
      },
    }),
    raise_dispute: defineTool({
      name: 'raise_dispute',
      description: 'The customer says our records are wrong: the amount, or the loan itself. Pauses reminders and opens a case. Not for asking us to waive or reduce a correct amount; that is request_human.',
      input: z.object({
        category: z.enum(['amount', 'already_paid', 'never_took_loan', 'other']),
        details: z.string().min(3).max(1000),
      }),
      execute: async ({ category, details }, ctx) => {
        const gate = await requireAccount(backend, ctx);
        if (!gate.ok) return gate;
        const opened = await backend.raiseDispute({
          conversationId: gate.conversation.id,
          loanId: gate.loanId,
          category,
          details,
          createdAt: clock().toISOString(),
        });
        return { ok: true, caseId: opened.id };
      },
    }),
    set_contact_preference: defineTool({
      name: 'set_contact_preference',
      description:
        'Save the hours when we must not message this customer, or their permission to message before 08:00 and after 19:00.',
      input: z.object({
        ...avoidedHours,
        allowOutsideHours: z.boolean().optional().describe('Only when the customer clearly asks for it.'),
      }),
      execute: async ({ allowOutsideHours, ...hours }, ctx) => {
        const gate = await requireAccount(backend, ctx);
        if (!gate.ok) return gate;
        const conversationId = gate.conversation.id;
        if (allowOutsideHours === undefined) return avoidHours(backend, conversationId, hours);
        if (hours.avoidFromHour !== undefined || hours.avoidToHour !== undefined) {
          const saved = await avoidHours(backend, conversationId, hours);
          if (!saved.ok) return saved;
        }
        await backend.setContactPreference({ conversationId, allowOutsideHours });
        return { ok: true, ...hours, allowOutsideHours };
      },
    }),
  };
}

export function buildSalesTools(backend: LendingBackend, clock: Clock) {
  const rupees = z.number().refine(hasAtMostTwoDecimals, 'Use at most two decimal places.');

  return {
    ...buildAnyoneTools(backend, clock),
    set_contact_preference: buildAvoidHoursTool(backend),
    list_products: defineTool({
      name: 'list_products',
      description: 'Our loan products with their ids, amounts, yearly rate, tenure and fee.',
      input: z.object({}),
      execute: async () => ({
        ok: true,
        products: (await backend.listProducts()).map((product) => ({
          id: product.id,
          name: product.name,
          minAmount: formatPaise(product.minAmountPaise),
          maxAmount: formatPaise(product.maxAmountPaise),
          annualRatePercent: product.annualRateBps / 100,
          tenureMonths: product.tenureMonths,
          processingFee: formatPaise(product.processingFeePaise),
        })),
      }),
    }),
    check_indicative_eligibility: defineTool({
      name: 'check_indicative_eligibility',
      description: 'Estimate the monthly instalment and whether it fits the income. An estimate, never an approval.',
      input: z.object({
        productId: z.string().min(1).describe('An id from list_products.'),
        amountRupees: rupees.positive(),
        monthlyIncomeRupees: rupees.positive(),
        monthlyObligationsRupees: rupees.min(0).describe('What they already repay each month. 0 if none.'),
      }),
      execute: async (input) => {
        const product = await backend.getProduct(input.productId);
        if (!product) return { ok: false, reason: 'Unknown product id. Call list_products.' };
        const amountPaise = rupeesToPaise(input.amountRupees);
        const outside = outsideRange(product, amountPaise);
        if (outside) return { ok: false, reason: outside };
        const monthlyRate = product.annualRateBps / 10_000 / 12;
        const instalmentPaise = Math.round(
          (amountPaise * monthlyRate) / (1 - (1 + monthlyRate) ** -product.tenureMonths),
        );
        const sparePaise = rupeesToPaise(input.monthlyIncomeRupees) - rupeesToPaise(input.monthlyObligationsRupees);
        return {
          ok: true,
          estimateOnly: 'This is indicative and not an approval.',
          estimatedMonthlyInstalment: formatPaise(instalmentPaise),
          looksAffordable: instalmentPaise <= sparePaise * AFFORDABLE_SHARE,
        };
      },
    }),
    opt_out: defineTool({
      name: 'opt_out',
      description: 'The customer does not want marketing messages. Stops all loan offers.',
      input: z.object({}),
      execute: async (_input, ctx) => {
        await backend.optOut({ conversationId: conversationIdFrom(ctx), createdAt: clock().toISOString() });
        return { ok: true, optedOut: true };
      },
    }),
    schedule_follow_up: defineTool({
      name: 'schedule_follow_up',
      description: 'Contact this customer again on a date they chose.',
      input: z.object({ date: z.string().refine(isIsoDate, 'Use YYYY-MM-DD.').describe('YYYY-MM-DD') }),
      execute: async ({ date }, ctx) => {
        const latest = addIstDays(clock(), MAX_FOLLOW_UP_DAYS);
        if (date <= istDateString(clock()) || date > latest) {
          return { ok: false, reason: `Choose a date after today and no later than ${latest}.` };
        }
        await backend.scheduleFollowUp({
          conversationId: conversationIdFrom(ctx),
          date,
          createdAt: clock().toISOString(),
        });
        return { ok: true, date };
      },
    }),
  };
}

export function outsideRange(
  product: { minAmountPaise: number; maxAmountPaise: number },
  amountPaise: number,
): string | undefined {
  if (amountPaise >= product.minAmountPaise && amountPaise <= product.maxAmountPaise) return undefined;
  return `This product covers ${formatPaise(product.minAmountPaise)} to ${formatPaise(product.maxAmountPaise)}.`;
}

function hardshipPauseDays(kind: HardshipKind): number {
  return kind === 'bereavement' || kind === 'medical' ? 30 : 14;
}
