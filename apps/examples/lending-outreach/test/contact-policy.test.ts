import { describe, expect, test } from 'bun:test';
import { decideContact, istDateString, selectOutreach, zonedParts } from '../src/contact-policy.js';
import { DEFAULT_CONTACT_POLICY, type ContactRecord, type Customer, type Loan, type SalesHistory } from '../src/types.js';
import { IST_0759, IST_0800, IST_1000, IST_1230, IST_1859, IST_1900 } from './helpers.js';

function customer(overrides: Partial<Customer> = {}): Customer {
  return {
    id: 'cust',
    name: 'Test',
    phone: '+91 55501 19999',
    language: 'en',
    yearOfBirth: 1980,
    marketingConsent: true,
    optedOut: false,
    isLead: false,
    avoidFromHour: null,
    avoidToHour: null,
    allowOutsideHours: false,
    pausedUntil: null,
    pauseReason: null,
    contactStopped: false,
    numberBlocked: false,
    ...overrides,
  };
}

function loan(overrides: Partial<Loan> = {}): Loan {
  return {
    id: 'loan',
    customerId: 'cust',
    last4: '1234',
    amountDuePaise: 100_000,
    dueDate: '2027-01-05',
    lateFeePaise: 0,
    disputed: false,
    openPromise: null,
    ...overrides,
  };
}

function contact(createdAt: Date): ContactRecord {
  return {
    id: crypto.randomUUID(),
    customerId: 'cust',
    conversationId: 'c1',
    campaign: 'post_due',
    createdAt: createdAt.toISOString(),
    content: 'hello',
    allowed: true,
    reason: null,
  };
}

describe('IST clock fixtures', () => {
  test('map onto the hour boundaries the hours rule uses', () => {
    expect(zonedParts(IST_0759).hour).toBe(7);
    expect(zonedParts(IST_0759).minute).toBe(59);
    expect(zonedParts(IST_0800).hour).toBe(8);
    expect(zonedParts(IST_0800).minute).toBe(0);
    expect(zonedParts(IST_1859).hour).toBe(18);
    expect(zonedParts(IST_1859).minute).toBe(59);
    expect(zonedParts(IST_1900).hour).toBe(19);
    expect(zonedParts(IST_1900).minute).toBe(0);
    expect(istDateString(IST_1000)).toBe('2027-01-15');
  });
});

describe('decideContact hours', () => {
  test('blocks 07:59 IST and allows 08:00 IST', () => {
    expect(decideContact({
      campaign: 'pre_due',
      customer: customer(),
      loan: loan(),
      recentContacts: [],
      now: IST_0759,
      policy: DEFAULT_CONTACT_POLICY,
    })).toEqual({ allowed: false, reason: 'outside_hours' });
    expect(decideContact({
      campaign: 'pre_due',
      customer: customer(),
      loan: loan(),
      recentContacts: [],
      now: IST_0800,
      policy: DEFAULT_CONTACT_POLICY,
    })).toEqual({ allowed: true });
  });

  test('allows 18:59 IST and blocks 19:00 IST', () => {
    expect(decideContact({
      campaign: 'pre_due',
      customer: customer(),
      recentContacts: [],
      now: IST_1859,
      policy: DEFAULT_CONTACT_POLICY,
    }).allowed).toBe(true);
    expect(decideContact({
      campaign: 'pre_due',
      customer: customer(),
      recentContacts: [],
      now: IST_1900,
      policy: DEFAULT_CONTACT_POLICY,
    })).toEqual({ allowed: false, reason: 'outside_hours' });
  });

  test('honours an avoided window', () => {
    expect(decideContact({
      campaign: 'post_due',
      customer: customer({ avoidFromHour: 12, avoidToHour: 14 }),
      recentContacts: [],
      now: IST_1230,
      policy: DEFAULT_CONTACT_POLICY,
    })).toEqual({ allowed: false, reason: 'avoided_time' });
  });

  test('authorised outside hours may be contacted at 07:59', () => {
    expect(decideContact({
      campaign: 'pre_due',
      customer: customer({ allowOutsideHours: true }),
      recentContacts: [],
      now: IST_0759,
      policy: DEFAULT_CONTACT_POLICY,
    })).toEqual({ allowed: true });
  });
});

describe('decideContact blocked reasons', () => {
  test('paused', () => {
    expect(decideContact({
      campaign: 'post_due',
      customer: customer({ pausedUntil: '2027-02-01T00:00:00.000Z', pauseReason: 'bereavement' }),
      recentContacts: [],
      now: IST_1000,
      policy: DEFAULT_CONTACT_POLICY,
    })).toEqual({ allowed: false, reason: 'paused' });
  });

  test('number_blocked and stopped apply to every campaign', () => {
    for (const campaign of ['pre_due', 'post_due', 'sales'] as const) {
      const base = { campaign, recentContacts: [], now: IST_1000, policy: DEFAULT_CONTACT_POLICY };
      expect(decideContact({ ...base, customer: customer({ numberBlocked: true }) }).reason).toBe('number_blocked');
      expect(decideContact({ ...base, customer: customer({ contactStopped: true }) }).reason).toBe('stopped');
    }
  });

  test('opted_out on sales', () => {
    expect(decideContact({
      campaign: 'sales',
      customer: customer({ optedOut: true, isLead: true }),
      recentContacts: [],
      now: IST_1000,
      policy: DEFAULT_CONTACT_POLICY,
    })).toEqual({ allowed: false, reason: 'opted_out' });
  });

  test('open_dispute', () => {
    expect(decideContact({
      campaign: 'post_due',
      customer: customer(),
      loan: loan({ disputed: true }),
      recentContacts: [],
      now: IST_1000,
      policy: DEFAULT_CONTACT_POLICY,
    })).toEqual({ allowed: false, reason: 'open_dispute' });
  });

  test('open_promise still in date', () => {
    expect(decideContact({
      campaign: 'post_due',
      customer: customer(),
      loan: loan({
        openPromise: {
          id: 'p1',
          conversationId: 'c',
          loanId: 'loan',
          amountPaise: 100,
          payBy: '2027-01-20',
          method: 'upi',
          status: 'open',
          createdAt: IST_1000.toISOString(),
        },
      }),
      recentContacts: [],
      now: IST_1000,
      policy: DEFAULT_CONTACT_POLICY,
    })).toEqual({ allowed: false, reason: 'open_promise' });
  });

  test('active_conversation', () => {
    expect(decideContact({
      campaign: 'pre_due',
      customer: customer(),
      recentContacts: [],
      now: IST_1000,
      policy: DEFAULT_CONTACT_POLICY,
      hasOpenConversation: true,
    })).toEqual({ allowed: false, reason: 'active_conversation' });
  });

  test('day cap', () => {
    expect(decideContact({
      campaign: 'pre_due',
      customer: customer(),
      recentContacts: [contact(IST_1000)],
      now: IST_1000,
      policy: DEFAULT_CONTACT_POLICY,
    })).toEqual({ allowed: false, reason: 'contact_cap' });
  });

  test('week cap across earlier days', () => {
    const day1 = new Date('2027-01-12T04:30:00.000Z');
    const day2 = new Date('2027-01-13T04:30:00.000Z');
    const day3 = new Date('2027-01-14T04:30:00.000Z');
    expect(decideContact({
      campaign: 'pre_due',
      customer: customer(),
      recentContacts: [contact(day1), contact(day2), contact(day3)],
      now: IST_1000,
      policy: DEFAULT_CONTACT_POLICY,
    })).toEqual({ allowed: false, reason: 'contact_cap' });
  });
});

describe('selectOutreach', () => {
  const select = (
    overrides: Partial<Customer>,
    loans: Loan[],
    sales: Partial<SalesHistory> = {},
  ) =>
    selectOutreach({
      customer: customer({ isLead: true, ...overrides }),
      loans,
      sales: { leadSubmitted: false, followUpDate: null, lastContactAt: null, ...sales },
      now: IST_1000,
      policy: DEFAULT_CONTACT_POLICY,
    });

  test('an overdue loan beats an upcoming one, and both beat sales', () => {
    const overdue = loan({ id: 'old', dueDate: '2027-01-01' });
    const upcoming = loan({ id: 'next', dueDate: '2027-01-18' });
    expect(select({}, [upcoming, overdue])).toMatchObject({ campaign: 'post_due', loan: { id: 'old' } });
    expect(select({}, [upcoming])).toMatchObject({ campaign: 'pre_due', loan: { id: 'next' } });
    expect(select({}, [])).toEqual({ campaign: 'sales', loan: null });
  });

  test('a disputed loan does not hide another overdue one', () => {
    const disputed = loan({ id: 'disputed', disputed: true });
    expect(select({}, [disputed, loan({ id: 'other' })])).toMatchObject({ loan: { id: 'other' } });
    expect(select({}, [disputed])).toMatchObject({ loan: { id: 'disputed' } });
  });

  test('nothing is due without a debt, a lead or consent', () => {
    expect(select({ isLead: false }, [])).toBeNull();
    expect(select({ marketingConsent: false }, [])).toBeNull();
    expect(select({ isLead: false }, [loan({ dueDate: '2027-01-21' })])).toBeNull();
    expect(select({ isLead: false }, [loan({ amountDuePaise: 0 })])).toBeNull();
  });

  test('a lead is messaged once, then only on the date they asked for', () => {
    const contacted = '2027-01-10T05:00:00.000Z';
    expect(select({}, [], { lastContactAt: contacted })).toBeNull();
    expect(select({}, [], { leadSubmitted: true })).toBeNull();
    expect(select({}, [], { lastContactAt: contacted, followUpDate: '2027-01-16' })).toBeNull();
    expect(select({}, [], { lastContactAt: contacted, followUpDate: '2027-01-15' })?.campaign).toBe('sales');
    expect(
      select({}, [], { lastContactAt: IST_1000.toISOString(), followUpDate: '2027-01-15' }),
    ).toBeNull();
  });
});
