import { addDays, localTime } from '../platform/clock.js';

const TIME_ZONE = 'Asia/Kolkata';

export interface CustomerRecord {
  customerId: string;
  firstName: string;
  preferredLanguage: string;
  timeZone: string;
  stopAutomatedMessages: boolean;
  pausedUntil: string | null;
  preferredHours: { from: number; to: number } | null;
}

export interface MockSystems {
  today: string;
  customers: Map<string, CustomerRecord>;
  loans: Map<string, LoanRecord>;
  leads: Map<string, LeadRecord>;
  payments: Map<string, { status: 'received' | 'processing'; amount: number; receivedOn: string | null }>;
  promises: { loanId: string; amount: number; date: string }[];
  dueDayChanges: { loanId: string; day: number }[];
  disputes: { loanId: string; category: string; details: string }[];
  hardshipReviews: { loanId: string; situation: string; affordableAmount: number | null }[];
  paymentLinks: { loanId: string; amount: number }[];
  eligibilityChecks: { leadId: string; productId: string; amount: number }[];
  advisorCalls: { leadId: string; slotId: string }[];
  applicationLinks: { leadId: string; productId: string }[];
  handoffs: { customerId: string; reason: string; summary: string }[];
  messages: { customerId: string; text: string; footer: string }[];
}

export interface LoanRecord {
  loanId: string;
  customerId: string;
  product: string;
  instalment: number;
  amountDue: number;
  charges: { name: string; amount: number }[];
  dueDate: string;
  autopay: 'active' | 'inactive';
}

export interface LeadRecord {
  leadId: string;
  interest: string;
  source: string;
  marketingConsent: boolean;
  stage: 'new' | 'qualified' | 'application_sent' | 'applied' | 'not_interested';
}

/** Sample records with dates relative to today, so the examples never go stale. */
export function createMockState(now: Date = new Date()): MockSystems {
  const today = localTime(now, TIME_ZONE).date;
  const customer = (customerId: string, firstName: string, preferredLanguage: string): [string, CustomerRecord] => [
    customerId,
    { customerId, firstName, preferredLanguage, timeZone: TIME_ZONE, stopAutomatedMessages: false, pausedUntil: null, preferredHours: null },
  ];
  const loan = (record: LoanRecord): [string, LoanRecord] => [record.customerId, record];

  return {
    today,
    customers: new Map([
      customer('CUST-1001', 'Priya', 'Hinglish (Hindi in Latin script)'),
      customer('CUST-1002', 'Rahul', 'English'),
      customer('CUST-1003', 'सुनीता', 'Hindi (Devanagari script)'),
      customer('CUST-2001', 'Vikram', 'Hinglish (Hindi in Latin script)'),
      customer('CUST-2002', 'Anjali', 'English'),
      customer('CUST-2003', 'रमेश', 'Hindi (Devanagari script)'),
      customer('LEAD-3001', 'Karan', 'Hinglish (Hindi in Latin script)'),
      customer('LEAD-3002', 'Neha', 'English'),
      customer('LEAD-3003', 'मोहन', 'Hindi (Devanagari script)'),
    ]),
    loans: new Map([
      loan({ loanId: 'LN-501', customerId: 'CUST-1001', product: 'Two-wheeler loan', instalment: 4250, amountDue: 4250, charges: [], dueDate: addDays(today, 3), autopay: 'inactive' }),
      loan({ loanId: 'LN-502', customerId: 'CUST-1002', product: 'Personal loan', instalment: 12800, amountDue: 12800, charges: [], dueDate: addDays(today, 5), autopay: 'active' }),
      loan({ loanId: 'LN-503', customerId: 'CUST-1003', product: 'Gold loan', instalment: 6100, amountDue: 6100, charges: [], dueDate: addDays(today, 2), autopay: 'inactive' }),
      loan({ loanId: 'LN-601', customerId: 'CUST-2001', product: 'Two-wheeler loan', instalment: 3900, amountDue: 4200, charges: [{ name: 'Late payment charge', amount: 300 }], dueDate: addDays(today, -12), autopay: 'inactive' }),
      loan({ loanId: 'LN-602', customerId: 'CUST-2002', product: 'Personal loan', instalment: 15500, amountDue: 16250, charges: [{ name: 'Late payment charge', amount: 750 }], dueDate: addDays(today, -21), autopay: 'inactive' }),
      loan({ loanId: 'LN-603', customerId: 'CUST-2003', product: 'Tractor loan', instalment: 9400, amountDue: 9850, charges: [{ name: 'Late payment charge', amount: 450 }], dueDate: addDays(today, -35), autopay: 'inactive' }),
    ]),
    leads: new Map([
      ['LEAD-3001', { leadId: 'LEAD-3001', interest: 'Two-wheeler loan', source: 'Website enquiry', marketingConsent: true, stage: 'new' }],
      ['LEAD-3002', { leadId: 'LEAD-3002', interest: 'Personal loan', source: 'Mobile app', marketingConsent: true, stage: 'new' }],
      ['LEAD-3003', { leadId: 'LEAD-3003', interest: 'Gold loan', source: 'Branch visit', marketingConsent: true, stage: 'new' }],
    ]),
    payments: new Map([['UPI-778812', { status: 'received', amount: 16250, receivedOn: addDays(today, -1) }]]),
    promises: [],
    dueDayChanges: [],
    disputes: [],
    hardshipReviews: [],
    paymentLinks: [],
    eligibilityChecks: [],
    advisorCalls: [],
    applicationLinks: [],
    handoffs: [],
    messages: [],
  };
}
