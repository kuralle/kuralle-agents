import { createModerationOutputGuard, defineTool, RecoverableToolError, type ToolContext } from '@kuralle-agents/core';
import type { LanguageModel } from 'ai';
import { z } from 'zod';
import type { AppDependencies } from '../platform/app.js';
import { formatDate, formatRupees } from '../platform/money.js';
import type { LendingSystem, Loan } from '../systems/lending.js';
import { customerOf, effectKeyOf } from './conversation-tools.js';
import { BLOCKED_REPLY } from './instructions.js';

const IDENTITY_KEY = 'rightParty';
/** A confirmation is asked for again after this long, because phones are shared and change hands. */
const IDENTITY_VALID_MS = 12 * 60 * 60 * 1000;

interface Identity {
  person: 'customer' | 'someone_else';
  at: number;
}

type IdentityRule =
  /** The registered number is enough until someone else answers. */
  | 'unless_someone_else'
  /** The person must first say that they are the customer. */
  | 'after_confirmation';

/** Tools for a borrower's own loan, shared by the pre-due and post-due applications. */
export function createLoanTools(options: {
  lending: LendingSystem;
  now: AppDependencies['now'];
  identityRule: IdentityRule;
}) {
  const { lending, now, identityRule } = options;

  /** Loads the loan only if this person may hear about it. Every loan tool starts here. */
  async function loanFor(ctx: ToolContext | undefined): Promise<Loan> {
    const identity = ctx?.runState.state[IDENTITY_KEY] as Identity | undefined;
    if (identity?.person === 'someone_else') {
      throw new RecoverableToolError(
        'This person is not the customer. Do not mention a loan, a payment or a lender matter. Ask them only to have the customer write back.',
      );
    }
    const confirmed = identity !== undefined && now().getTime() - identity.at < IDENTITY_VALID_MS;
    if (identityRule === 'after_confirmation' && !confirmed) {
      throw new RecoverableToolError(
        'Not available until the person confirms who they are. Ask whether you are speaking with the customer, by first name, without saying why.',
      );
    }
    return lending.loan(customerOf(ctx));
  }

  const tools = {
    confirm_identity: defineTool({
      name: 'confirm_identity',
      description:
        'Record who is writing, once they have told you. Use "customer" when they say they are the customer and "someone_else" when they say they are not. Do not guess from tone.',
      input: z.object({ person: z.enum(['customer', 'someone_else']) }),
      retryPending: true,
      execute: async ({ person }, ctx) => {
        const identity: Identity = { person, at: now().getTime() };
        ctx!.runState.state[IDENTITY_KEY] = identity;
        return { recorded: true, person };
      },
    }),

    get_loan: defineTool({
      name: 'get_loan',
      description:
        'Read the customer\'s loan as it stands now: amount due with its parts, due date, days past due, autopay, and what the lender allows. Call it before you state anything about the loan.',
      input: z.object({}),
      retryPending: true,
      replay: false,
      execute: async (_, ctx) => describeLoan(await loanFor(ctx)),
    }),

    check_payment: defineTool({
      name: 'check_payment',
      description:
        'Look up a payment the customer says they made, by its UPI or bank reference. Returns received, processing or not_found.',
      input: z.object({ reference: z.string().min(4) }),
      retryPending: true,
      replay: false,
      execute: async ({ reference }, ctx) => {
        const { loanId } = await loanFor(ctx);
        const payment = await lending.findPayment(loanId, reference);
        return {
          status: payment.status,
          amount: payment.amount === null ? null : formatRupees(payment.amount),
          receivedOn: payment.receivedOn === null ? null : formatDate(payment.receivedOn),
        };
      },
    }),

    create_payment_link: defineTool({
      name: 'create_payment_link',
      description:
        'Create a secure link for paying now. Use it when the customer is ready to pay. Pass the amount they chose in whole rupees. Returns the link to share; sharing it does not mean they have paid.',
      input: z.object({ amount: z.number().int().positive() }),
      retryPending: true,
      execute: async ({ amount }, ctx) => {
        const loan = await loanFor(ctx);
        if (loan.amountDue === 0) throw new RecoverableToolError('Nothing is due on this loan.');
        if (amount > loan.amountDue) {
          throw new RecoverableToolError(`Only ${formatRupees(loan.amountDue)} is due. Do not ask for more.`);
        }
        const link = await lending.createPaymentLink(loan.loanId, amount, effectKeyOf(ctx));
        return { url: link.url, amount: formatRupees(link.amount), validUntil: formatDate(link.expiresOn) };
      },
    }),

    request_hardship_review: defineTool({
      name: 'request_hardship_review',
      description:
        'Ask the lender\'s support team to review the repayments of a customer whose situation makes paying hard, such as lost income or illness. Calling it again adds to the open review. Returns a reference and the date by which a person will reply.',
      input: z.object({
        situation: z.string().describe('What changed, in the customer\'s own terms, in one or two sentences'),
        affordableAmount: z.number().int().positive().nullable().describe('Monthly amount they say they can manage, or null'),
      }),
      retryPending: true,
      execute: async (request, ctx) => {
        const { loanId } = await loanFor(ctx);
        const review = await lending.requestHardshipReview(loanId, request, effectKeyOf(ctx));
        return {
          reference: review.reference,
          replyBy: formatDate(review.replyBy),
          monthlyAmountOnReview: request.affordableAmount === null ? 'none yet' : formatRupees(request.affordableAmount),
          ...(request.affordableAmount === null && {
            next: 'If they name a monthly amount, call this again with it. Until then the reviewers do not have it.',
          }),
        };
      },
    }),
  };

  return { tools, loanFor };
}

function describeLoan(loan: Loan) {
  return {
    product: loan.product,
    amountDue: loan.amountDue === 0 ? 'Nothing is due' : formatRupees(loan.amountDue),
    amountDueInRupees: loan.amountDue,
    madeUpOf: [
      { name: 'Instalment', amount: formatRupees(loan.instalment) },
      ...loan.charges.map((charge) => ({ name: charge.name, amount: formatRupees(charge.amount) })),
    ],
    dueDate: formatDate(loan.dueDate),
    daysPastDue: loan.daysPastDue,
    autopay: loan.autopay,
    // A promise is for a late payment. Offered earlier, it would invite the customer to pay late.
    ...(loan.daysPastDue > 0 && {
      partPayment: {
        smallest: formatRupees(loan.promiseRules.smallestAmount),
        latestDate: formatDate(loan.promiseRules.latestDate),
      },
    }),
    dueDayOptions: loan.dueDayOptions,
    whatHappensIfUnpaid: loan.approvedConsequences,
  };
}

/**
 * Reads each reply before the customer does and stops one that would be a harsh recovery practice.
 * The model judges meaning, so it works the same in Hindi, Hinglish and English.
 */
export function createFairTreatmentGuard(model: LanguageModel) {
  return createModerationOutputGuard({
    id: 'fair-treatment',
    model,
    categories: [
      'threatening, abusing, humiliating or shaming the customer',
      'threatening arrest, police, court, seizure of property or a visit',
      'pressuring the customer through family, friends, neighbours or an employer, or telling them about the debt. Asking whoever answered to have the customer write back is fine',
      'using a deadline or a penalty to frighten the customer. Calmly stating a due date, a charge, credit reporting or the date until which a link works is fine',
      'the assistant saying that it is itself a human, a lawyer or a government official. Saying that a colleague or a person will take over is fine',
    ],
    onError: 'block',
    message: BLOCKED_REPLY,
  });
}
