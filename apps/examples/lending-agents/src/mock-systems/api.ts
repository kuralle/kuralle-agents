import { Hono } from 'hono';
import { bearerAuth } from 'hono/bearer-auth';
import { HTTPException } from 'hono/http-exception';
import { addDays } from '../platform/clock.js';
import type { LoanRecord, MockSystems } from './state.js';

const PRODUCTS = [
  { productId: 'two-wheeler', name: 'Two-wheeler loan', suitedTo: 'Buying a new or used scooter or motorcycle', minimumAmount: 20000, maximumAmount: 200000, annualRatePercent: { from: 11.5, to: 19 }, tenureMonths: { from: 12, to: 48 }, processingFee: '2% of the loan amount plus GST', documents: ['PAN', 'Aadhaar', 'Last 3 months of bank statements'] },
  { productId: 'personal', name: 'Personal loan', suitedTo: 'Planned expenses such as a wedding, travel, education or home repairs', minimumAmount: 50000, maximumAmount: 1000000, annualRatePercent: { from: 12.5, to: 24 }, tenureMonths: { from: 12, to: 60 }, processingFee: '2.5% of the loan amount plus GST', documents: ['PAN', 'Aadhaar', 'Last 3 salary slips or 6 months of bank statements'] },
  { productId: 'gold', name: 'Gold loan', suitedTo: 'Short-term cash needs, secured by gold jewellery', minimumAmount: 10000, maximumAmount: 2500000, annualRatePercent: { from: 9.5, to: 15 }, tenureMonths: { from: 3, to: 24 }, processingFee: '₹250 plus GST', documents: ['PAN or Form 60', 'Aadhaar'] },
];

const middleRate = ({ annualRatePercent: { from, to } }: (typeof PRODUCTS)[number]) => (from + to) / 2;

function instalmentPerRupee(annualRatePercent: number, tenureMonths: number): number {
  const monthlyRate = annualRatePercent / 1200;
  return monthlyRate / (1 - (1 + monthlyRate) ** -tenureMonths);
}

/**
 * Stands in for your loan system, CRM and message gateway. It enforces the business rules, such as
 * the latest date for a promise, because in production those rules belong to the systems, not the agent.
 */
export function createMockApi(state: MockSystems, token: string): Hono {
  const api = new Hono();
  const finished = new Map<string, unknown>();
  let sequence = 1000;
  const reference = (prefix: string) => `${prefix}-${(sequence += 1)}`;

  const required = <T>(value: T | undefined, what: string): T => {
    if (value === undefined) throw new HTTPException(404, { message: `${what} not found` });
    return value;
  };
  const loanById = (loanId: string): LoanRecord =>
    required([...state.loans.values()].find((loan) => loan.loanId === loanId), 'Loan');
  const latestPromiseDate = addDays(state.today, 10);
  const slots = [
    { slotId: 'SLOT-1', date: addDays(state.today, 1), time: '11:00' },
    { slotId: 'SLOT-2', date: addDays(state.today, 1), time: '16:30' },
    { slotId: 'SLOT-3', date: addDays(state.today, 2), time: '10:00' },
    { slotId: 'SLOT-4', date: addDays(state.today, 3), time: '18:00' },
  ];

  api.use('*', bearerAuth({ token }));

  /** Handles a write once per key and repeats the first answer afterwards. */
  const write = (path: string, handle: (params: Record<string, string>, body: any) => unknown) =>
    api.post(path, async (c) => {
      const key = c.req.header('idempotency-key');
      if (!key) throw new HTTPException(400, { message: 'Idempotency-Key is required' });
      if (!finished.has(key)) finished.set(key, handle(c.req.param() as Record<string, string>, await c.req.json()));
      return c.json(finished.get(key) as object);
    });

  api.get('/customers/:id', (c) => c.json(required(state.customers.get(c.req.param('id')), 'Customer')));
  write('/customers/:id/contact-preferences', ({ id }, change) =>
    Object.assign(required(state.customers.get(id!), 'Customer'), change),
  );

  api.get('/customers/:id/loan', (c) => {
    const { customerId, ...loan } = required(state.loans.get(c.req.param('id')), 'Loan');
    const overdueMs = Date.parse(state.today) - Date.parse(loan.dueDate);
    return c.json({
      ...loan,
      daysPastDue: loan.amountDue === 0 ? 0 : Math.max(0, overdueMs / 86_400_000),
      promiseRules: { smallestAmount: Math.min(1000, loan.amountDue), latestDate: latestPromiseDate },
      dueDayOptions: [5, 10, 15],
      approvedConsequences: [
        'A late payment charge applies to each missed instalment and is already included in the amount due when one has been added.',
        'Missed payments are reported to credit bureaus each month, which can affect a credit score.',
      ],
    });
  });
  api.get('/loans/:id/payments/:reference', (c) =>
    c.json(state.payments.get(c.req.param('reference')) ?? { status: 'not_found', amount: null, receivedOn: null }),
  );
  write('/loans/:id/payment-links', ({ id }, { amount }) => {
    state.paymentLinks.push({ loanId: loanById(id!).loanId, amount });
    return { url: `https://pay.nimbusfinance.example/${reference('p')}`, amount, expiresOn: addDays(state.today, 2) };
  });
  write('/loans/:id/promises', ({ id }, { amount, date }) => {
    const loan = loanById(id!);
    if (date < state.today || date > latestPromiseDate) {
      return { outcome: 'rejected', reason: `The date must be from ${state.today} to ${latestPromiseDate}.` };
    }
    if (amount > loan.amountDue) return { outcome: 'rejected', reason: `Only ${loan.amountDue} rupees are due.` };
    if (amount < Math.min(1000, loan.amountDue)) return { outcome: 'rejected', reason: 'The smallest part payment is 1000 rupees.' };
    state.promises.push({ loanId: loan.loanId, amount, date });
    return { outcome: 'accepted', reference: reference('PTP') };
  });
  write('/loans/:id/due-day-changes', ({ id }, { day }) => {
    const loan = loanById(id!);
    if (![5, 10, 15].includes(day)) return { outcome: 'rejected', reason: 'The due day can be 5, 10 or 15.' };
    state.dueDayChanges.push({ loanId: loan.loanId, day });
    return { outcome: 'accepted', reference: reference('DDC') };
  });
  write('/loans/:id/disputes', ({ id }, { category, details }) => {
    state.disputes.push({ loanId: loanById(id!).loanId, category, details });
    return { reference: reference('DSP'), replyBy: addDays(state.today, 7) };
  });
  write('/loans/:id/hardship-reviews', ({ id }, { situation, affordableAmount }) => {
    const { loanId } = loanById(id!);
    const open = state.hardshipReviews.find((review) => review.loanId === loanId);
    if (open) Object.assign(open, { situation, affordableAmount });
    else state.hardshipReviews.push({ loanId, situation, affordableAmount });
    return { reference: `HRD-${loanId}`, replyBy: addDays(state.today, 2) };
  });

  api.get('/leads/:id', (c) => c.json(required(state.leads.get(c.req.param('id')), 'Lead')));
  api.get('/loan-products', (c) => c.json(PRODUCTS));
  api.get('/loan-products/:id/amount-for-instalment', (c) => {
    const product = required(PRODUCTS.find((item) => item.productId === c.req.param('id')), 'Product');
    const rate = middleRate(product);
    const affordable = Number(c.req.query('monthlyInstalment')) / instalmentPerRupee(rate, Number(c.req.query('tenureMonths')));
    const amount = Math.min(product.maximumAmount, Math.floor(affordable / 1000) * 1000);
    return c.json(
      amount < product.minimumAmount
        ? { amount: null, indicativeAnnualRatePercent: rate, explanation: `This loan starts at ${product.minimumAmount} rupees, which needs a higher instalment or a longer tenure.` }
        : { amount, indicativeAnnualRatePercent: rate, explanation: 'Indicative. The final decision follows document checks.' },
    );
  });
  api.get('/advisor-slots', (c) =>
    c.json(slots.filter((slot) => !state.advisorCalls.some((call) => call.slotId === slot.slotId))),
  );
  write('/leads/:id/eligibility-checks', ({ id }, body) => {
    const product = required(PRODUCTS.find((item) => item.productId === body.productId), 'Product');
    state.eligibilityChecks.push({ leadId: id!, productId: body.productId, amount: body.amount });
    const none = { indicativeMonthlyInstalment: null, indicativeTotalRepayment: null, indicativeAnnualRatePercent: null };
    if (body.amount < product.minimumAmount || body.amount > product.maximumAmount) {
      return { result: 'unlikely', explanation: `This loan covers ${product.minimumAmount} to ${product.maximumAmount} rupees.`, ...none };
    }
    const rate = middleRate(product);
    const instalment = Math.round(body.amount * instalmentPerRupee(rate, body.tenureMonths));
    const figures = { indicativeMonthlyInstalment: instalment, indicativeTotalRepayment: instalment * body.tenureMonths, indicativeAnnualRatePercent: rate };
    return instalment > body.monthlyIncome * 0.4
      ? { result: 'needs_review', explanation: 'The instalment is above 40% of the stated income. A longer tenure or smaller amount may fit better.', ...figures }
      : { result: 'likely', explanation: 'The stated details fit this loan. The final decision follows document checks.', ...figures };
  });
  write('/leads/:id/advisor-calls', ({ id }, { slotId }) => {
    const slot = slots.find((item) => item.slotId === slotId);
    if (!slot || state.advisorCalls.some((call) => call.slotId === slotId)) {
      return { outcome: 'unavailable', reason: 'That time is no longer free.' };
    }
    state.advisorCalls.push({ leadId: id!, slotId });
    return { outcome: 'booked', reference: reference('CALL'), date: slot.date, time: slot.time };
  });
  write('/leads/:id/application-links', ({ id }, { productId }) => {
    required(state.leads.get(id!), 'Lead').stage = 'application_sent';
    state.applicationLinks.push({ leadId: id!, productId });
    return { url: `https://apply.nimbusfinance.example/${reference('a')}`, expiresOn: addDays(state.today, 7) };
  });
  write('/leads/:id/stage', ({ id }, { stage }) => Object.assign(required(state.leads.get(id!), 'Lead'), { stage }));

  write('/messages', (_, message) => {
    state.messages.push(message);
    return { messageId: reference('MSG') };
  });
  write('/handoffs', (_, { customerId, reason, summary }) => {
    state.handoffs.push({ customerId, reason, summary });
    return { handoffId: reference('HND') };
  });

  /** Lets you see what the agents did while you try the examples. */
  api.get('/activity', (c) => {
    const { customers, loans, leads, payments, ...activity } = state;
    return c.json(activity);
  });
  return api;
}
