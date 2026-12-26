import { z } from 'zod';
import type { ApiClient } from '../platform/api-client.js';

const loanSchema = z.object({
  loanId: z.string(),
  product: z.string(),
  instalment: z.number().int(),
  /** Everything owed now, charges included. Zero when nothing is due. */
  amountDue: z.number().int(),
  charges: z.array(z.object({ name: z.string(), amount: z.number().int() })),
  dueDate: z.string(),
  daysPastDue: z.number().int(),
  autopay: z.enum(['active', 'inactive']),
  promiseRules: z.object({ smallestAmount: z.number().int(), latestDate: z.string() }),
  dueDayOptions: z.array(z.number().int()),
  /** Statements the lender approved about what follows a missed payment. The agent may say nothing beyond them. */
  approvedConsequences: z.array(z.string()),
});

const paymentLinkSchema = z.object({ url: z.string(), amount: z.number().int(), expiresOn: z.string() });
const paymentSchema = z.object({
  status: z.enum(['received', 'processing', 'not_found']),
  amount: z.number().int().nullable(),
  receivedOn: z.string().nullable(),
});
const decisionSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('accepted'), reference: z.string() }),
  z.object({ outcome: z.literal('rejected'), reason: z.string() }),
]);
const caseSchema = z.object({ reference: z.string(), replyBy: z.string() });

export type Loan = z.infer<typeof loanSchema>;
export type Decision = z.infer<typeof decisionSchema>;
export type Case = z.infer<typeof caseSchema>;

export interface LendingSystem {
  loan(customerId: string): Promise<Loan>;
  findPayment(loanId: string, reference: string): Promise<z.infer<typeof paymentSchema>>;
  createPaymentLink(loanId: string, amount: number, key: string): Promise<z.infer<typeof paymentLinkSchema>>;
  recordPromise(loanId: string, promise: { amount: number; date: string }): Promise<Decision>;
  changeDueDay(loanId: string, day: number): Promise<Decision>;
  openDispute(loanId: string, dispute: { category: string; details: string }, key: string): Promise<Case>;
  requestHardshipReview(loanId: string, request: { situation: string; affordableAmount: number | null }, key: string): Promise<Case>;
}

export function createLendingSystem(api: ApiClient): LendingSystem {
  const loan = (loanId: string) => `/loans/${encodeURIComponent(loanId)}`;
  return {
    loan: (customerId) => api.get(`/customers/${encodeURIComponent(customerId)}/loan`, loanSchema),
    findPayment: (loanId, reference) =>
      api.get(`${loan(loanId)}/payments/${encodeURIComponent(reference)}`, paymentSchema),
    createPaymentLink: (loanId, amount, key) =>
      api.post(`${loan(loanId)}/payment-links`, { amount }, key, paymentLinkSchema),
    // These two keys name the business fact, so agreeing the same thing twice records it once.
    recordPromise: (loanId, promise) =>
      api.post(`${loan(loanId)}/promises`, promise, `promise:${loanId}:${promise.date}:${promise.amount}`, decisionSchema),
    changeDueDay: (loanId, day) =>
      api.post(`${loan(loanId)}/due-day-changes`, { day }, `due-day:${loanId}:${day}`, decisionSchema),
    openDispute: (loanId, dispute, key) => api.post(`${loan(loanId)}/disputes`, dispute, key, caseSchema),
    requestHardshipReview: (loanId, request, key) =>
      api.post(`${loan(loanId)}/hardship-reviews`, request, key, caseSchema),
  };
}
