import {
  IST_TIME_ZONE,
  type Campaign,
  type ContactBlockReason,
  type ContactDecision,
  type ContactPolicy,
  type ContactRecord,
  type Customer,
  type Loan,
  type SalesHistory,
} from './types.js';

export interface IstParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

export function zonedParts(now: Date, timeZone: string = IST_TIME_ZONE): IstParts {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = formatter.formatToParts(now);
  const value = (type: Intl.DateTimeFormatPartTypes) => {
    const found = parts.find((part) => part.type === type);
    if (!found) throw new Error(`Missing date part ${type}`);
    return Number(found.value);
  };
  return {
    year: value('year'),
    month: value('month'),
    day: value('day'),
    hour: value('hour'),
    minute: value('minute'),
  };
}

export function istDateString(now: Date, timeZone: string = IST_TIME_ZONE): string {
  const parts = zonedParts(now, timeZone);
  return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`;
}

export function formatIstLongDate(now: Date): string {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: IST_TIME_ZONE,
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  }).format(now);
}

/** Calendar date in IST plus `days` (may be negative), returned as YYYY-MM-DD. */
export function addIstDays(now: Date, days: number, timeZone: string = IST_TIME_ZONE): string {
  const parts = zonedParts(now, timeZone);
  const shifted = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days, 6, 30, 0));
  return istDateString(shifted, timeZone);
}

export function istDaysBetween(fromDate: string, toDate: string): number {
  const from = parseIsoDateUtc(fromDate);
  const to = parseIsoDateUtc(toDate);
  return Math.round((to.getTime() - from.getTime()) / 86_400_000);
}

export function decideContact(input: {
  campaign: Campaign;
  customer: Customer;
  loan?: Loan | null;
  recentContacts: ContactRecord[];
  now: Date;
  policy: ContactPolicy;
  hasOpenConversation?: boolean;
}): ContactDecision {
  const { campaign, customer, loan, recentContacts, now, policy } = input;
  const deny = (reason: ContactBlockReason): ContactDecision => ({ allowed: false, reason });

  if (input.hasOpenConversation) return deny('active_conversation');
  if (customer.numberBlocked) return deny('number_blocked');
  if (customer.contactStopped) return deny('stopped');
  if (isPaused(customer, now)) return deny('paused');
  if (campaign === 'sales' && customer.optedOut) return deny('opted_out');
  if (loan?.disputed && campaign !== 'sales') return deny('open_dispute');
  if (hasLivePromise(loan, now, policy.timeZone)) {
    return deny('open_promise');
  }

  const parts = zonedParts(now, policy.timeZone);
  const inHours = parts.hour >= policy.startHour && parts.hour < policy.endHour;
  if (!inHours && !customer.allowOutsideHours) return deny('outside_hours');
  if (inAvoidedWindow(customer, parts.hour)) return deny('avoided_time');

  const today = istDateString(now, policy.timeZone);
  const allowedContacts = recentContacts.filter((contact) => contact.allowed);
  const todayCount = allowedContacts.filter(
    (contact) => istDateString(new Date(contact.createdAt), policy.timeZone) === today,
  ).length;
  if (todayCount >= policy.maxContactsPerDay) return deny('contact_cap');

  const weekStart = addIstDays(now, -6, policy.timeZone);
  const weekCount = allowedContacts.filter((contact) => {
    const day = istDateString(new Date(contact.createdAt), policy.timeZone);
    return day >= weekStart && day <= today;
  }).length;
  if (weekCount >= policy.maxContactsPerWeek) return deny('contact_cap');

  return { allowed: true };
}

/** Who is due, and for which loan: overdue first, then an instalment falling due, then sales. */
export function selectOutreach(input: {
  customer: Customer;
  loans: Loan[];
  sales: SalesHistory;
  now: Date;
  policy: ContactPolicy;
}): { campaign: Campaign; loan: Loan | null } | null {
  const { customer, loans, sales, now, policy } = input;
  const today = istDateString(now, policy.timeZone);
  const unpaid = loans.filter((loan) => loan.amountDuePaise > 0);

  // One blocked loan must not hide another that can be discussed.
  const pick = (due: Loan[]) =>
    due.find((loan) => !loan.disputed && !hasLivePromise(loan, now, policy.timeZone)) ?? due[0];

  const overdue = pick(unpaid.filter((loan) => loan.dueDate < today));
  if (overdue) return { campaign: 'post_due', loan: overdue };

  const upcoming = pick(
    unpaid.filter((loan) => {
      const daysUntil = istDaysBetween(today, loan.dueDate);
      return daysUntil >= 0 && daysUntil <= policy.preDueDays;
    }),
  );
  if (upcoming) return { campaign: 'pre_due', loan: upcoming };

  if (customer.isLead && customer.marketingConsent && salesIsDue(sales, today, policy.timeZone)) {
    return { campaign: 'sales', loan: null };
  }
  return null;
}

/** A lead gets one opening message, and another only on a date they asked for. */
function salesIsDue(sales: SalesHistory, today: string, timeZone: string): boolean {
  const lastContact = sales.lastContactAt ? istDateString(new Date(sales.lastContactAt), timeZone) : null;
  if (sales.followUpDate) {
    return sales.followUpDate <= today && (lastContact === null || lastContact < sales.followUpDate);
  }
  return !sales.leadSubmitted && lastContact === null;
}

function isPaused(customer: Customer, now: Date): boolean {
  if (!customer.pausedUntil) return false;
  return new Date(customer.pausedUntil).getTime() > now.getTime();
}

function hasLivePromise(loan: Loan | null | undefined, now: Date, timeZone: string): boolean {
  const promise = loan?.openPromise;
  if (!promise || promise.status !== 'open') return false;
  const today = istDateString(now, timeZone);
  return promise.payBy >= today;
}

function inAvoidedWindow(customer: Customer, hour: number): boolean {
  const from = customer.avoidFromHour;
  const to = customer.avoidToHour;
  if (from === null || to === null) return false;
  if (from === to) return false;
  if (from < to) return hour >= from && hour < to;
  return hour >= from || hour < to;
}

function parseIsoDateUtc(date: string): Date {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const day = Number(date.slice(8, 10));
  return new Date(Date.UTC(year, month - 1, day));
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}
