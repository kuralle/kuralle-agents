import type { LendingBackend } from './backend.js';
import { formatIstLongDate } from './contact-policy.js';
import { formatPaise, type PaymentRecord } from './types.js';

/** Written out, because a model can read 2027-01-05 as 1 May or 5 February. */
function longDate(isoDate: string): string {
  return formatIstLongDate(new Date(`${isoDate}T00:00:00+05:30`));
}

export function describePayment(payment: PaymentRecord) {
  return {
    amount: formatPaise(payment.amountPaise),
    date: formatIstLongDate(new Date(payment.paidAt)),
    reference: payment.reference,
  };
}

/**
 * The account as it stands now. The service gives this to the account agent with every message:
 * a payment can arrive mid-chat, and an amount quoted earlier would then be a false statement.
 */
export async function accountFacts(backend: LendingBackend, loanId: string, today: string): Promise<string> {
  const account = await backend.getAccount(loanId, today);
  if (!account) throw new Error(`Loan ${loanId} could not be read.`);
  const promise = account.openPromise;
  const facts = {
    amountDue: formatPaise(account.amountDuePaise),
    lateFeeIncludedInAmountDue: formatPaise(account.lateFeePaise),
    dueDate: longDate(account.dueDate),
    daysOverdue: account.daysOverdue,
    recentPayments: account.recentPayments.map(describePayment),
    openPromise: promise ? { amount: formatPaise(promise.amountPaise), payBy: longDate(promise.payBy), method: promise.method } : 'None. No promise is recorded at this moment.',
  };
  return `Account facts now. They replace any different figure earlier in the chat:\n${JSON.stringify(facts)}`;
}
