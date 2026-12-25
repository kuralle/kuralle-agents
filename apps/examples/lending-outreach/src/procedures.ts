import { defineProcedure } from '@kuralle-agents/core';
import { z } from 'zod';
import type { LendingBackend } from './backend.js';
import { addIstDays, istDateString } from './contact-policy.js';
import { conversationIdFrom } from './session.js';
import { outsideRange, requireAccount } from './tools.js';
import {
  formatPaise,
  hasAtMostTwoDecimals,
  isIsoDate,
  rupeesToPaise,
  type Clock,
  type ContactPolicy,
} from './types.js';

const rupees = z.number().positive().refine(hasAtMostTwoDecimals, 'Use at most two decimal places.');

export const promiseState = z.object({
  amountRupees: rupees.describe('Amount in rupees.'),
  payBy: z.string().refine(isIsoDate, 'Use YYYY-MM-DD.').describe('YYYY-MM-DD'),
  method: z.enum(['upi', 'bank_transfer', 'debit_card', 'cash_branch']),
});

export function buildPromiseToPayProcedure(backend: LendingBackend, clock: Clock, policy: ContactPolicy) {
  return defineProcedure<z.infer<typeof promiseState>>({
    id: 'promise_to_pay',
    // The model sees only this line until it calls one of the procedure's tools.
    description:
      'Record a promise to pay an amount by a date. When the customer names an amount or a date, call promise_to_pay__update before you reply: ' +
      'a yes to details that are not saved does not count, and they would have to confirm twice.',
    stateSchema: promiseState,
    instructions:
      'Collect the amount, the date and the payment method. Save each detail with promise_to_pay__update as soon as you have it, ' +
      'then read all three back and ask the customer to confirm. When they agree, call promise_to_pay__record without fields before you write anything: an earlier refused call recorded nothing. ' +
      'It is recorded only when that returns ok true. If it returns ok false, explain why, correct the detail and ask again.',
    actions: {
      record: {
        description: 'Record the promise the customer has just confirmed.',
        requiresConfirmation: true,
        completesProcedure: true,
        effect: 'idempotent_write',
        execute: async ({ state, toolCtx }) => {
          const gate = await requireAccount(backend, toolCtx);
          if (!gate.ok) return gate;

          const today = istDateString(clock(), policy.timeZone);
          const latest = addIstDays(clock(), policy.maxPromiseDays, policy.timeZone);
          if (state.payBy < today || state.payBy > latest) {
            return { ok: false, reason: `The date must be from ${today} to ${latest}.` };
          }
          const account = await backend.getAccount(gate.loanId, today);
          const amountPaise = rupeesToPaise(state.amountRupees);
          if (!account || amountPaise > account.amountDuePaise) {
            return { ok: false, reason: `The amount is more than the ${formatPaise(account?.amountDuePaise ?? 0)} due.` };
          }

          const promise = await backend.recordPromise({
            conversationId: gate.conversation.id,
            loanId: gate.loanId,
            amountPaise,
            payBy: state.payBy,
            method: state.method,
            createdAt: clock().toISOString(),
          });
          return { ok: true, amount: formatPaise(promise.amountPaise), payBy: promise.payBy, method: promise.method };
        },
      },
    },
  });
}

export const leadState = z.object({
  productId: z.string().min(1).describe('An id from list_products.'),
  amountRupees: rupees,
  monthlyIncomeRupees: rupees,
  employment: z.enum(['salaried', 'self_employed', 'student', 'other']),
  consentToContact: z.literal(true).describe('True only when the customer agrees that we may contact them about this.'),
});

export function buildLeadProcedure(backend: LendingBackend, clock: Clock) {
  return defineProcedure<z.infer<typeof leadState>>({
    id: 'lead',
    description:
      'Submit a loan enquiry for a colleague to follow up. When the customer gives a detail for it, call lead__update before you reply: ' +
      'a yes to details that are not saved does not count, and they would have to confirm twice.',
    stateSchema: leadState,
    instructions:
      'Collect the product, amount, monthly income, employment and consent to be contacted. Save each detail with lead__update as soon as you have it, ' +
      'then read them back and ask the customer to confirm. When they agree, call lead__submit without fields before you write anything: an earlier refused call submitted nothing. ' +
      'It is submitted only when that returns ok true. This is an enquiry, not an approval.',
    actions: {
      submit: {
        description: 'Submit the enquiry the customer has just confirmed.',
        requiresConfirmation: true,
        completesProcedure: true,
        effect: 'idempotent_write',
        execute: async ({ state, toolCtx }) => {
          const product = await backend.getProduct(state.productId);
          if (!product) return { ok: false, reason: 'Unknown product id. Call list_products.' };
          const amountPaise = rupeesToPaise(state.amountRupees);
          const outside = outsideRange(product, amountPaise);
          if (outside) return { ok: false, reason: outside };
          const lead = await backend.submitLead({
            conversationId: conversationIdFrom(toolCtx),
            productId: product.id,
            amountPaise,
            monthlyIncomePaise: rupeesToPaise(state.monthlyIncomeRupees),
            employment: state.employment,
            createdAt: clock().toISOString(),
          });
          return { ok: true, leadId: lead.id, product: product.name, amount: formatPaise(lead.amountPaise) };
        },
      },
    },
  });
}
