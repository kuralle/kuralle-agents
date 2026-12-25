export type Campaign = 'pre_due' | 'post_due' | 'sales';
export type Language = 'en' | 'hi';
export type Clock = () => Date;
export type PromiseMethod = 'upi' | 'bank_transfer' | 'debit_card' | 'cash_branch';
export type PromiseStatus = 'open' | 'kept' | 'broken' | 'replaced';
export type HardshipKind = 'bereavement' | 'medical' | 'job_loss' | 'family_event' | 'other';
export type ConversationStatus = 'open' | 'ended';
export type EndedReason = 'idle' | 'wrong_person';
export type GuidanceStatus = 'proposed' | 'approved' | 'rejected';
export type MessageDirection = 'inbound' | 'outbound';

export const IST_TIME_ZONE = 'Asia/Kolkata';

export interface ContactPolicy {
  startHour: number;
  endHour: number;
  timeZone: string;
  maxContactsPerDay: number;
  maxContactsPerWeek: number;
  preDueDays: number;
  maxPromiseDays: number;
  /** A conversation with no message for this long is closed, so the customer can be contacted again. */
  idleHours: number;
}

export const DEFAULT_CONTACT_POLICY: ContactPolicy = {
  startHour: 8,
  endHour: 19,
  timeZone: IST_TIME_ZONE,
  maxContactsPerDay: 1,
  maxContactsPerWeek: 3,
  preDueDays: 5,
  maxPromiseDays: 15,
  idleHours: 24,
};

export type ContactBlockReason =
  | 'outside_hours'
  | 'avoided_time'
  | 'paused'
  | 'stopped'
  | 'number_blocked'
  | 'opted_out'
  | 'contact_cap'
  | 'open_promise'
  | 'open_dispute'
  | 'active_conversation';

export interface ContactDecision {
  allowed: boolean;
  reason?: ContactBlockReason;
}

export interface Customer {
  id: string;
  name: string;
  phone: string;
  language: Language;
  yearOfBirth: number;
  marketingConsent: boolean;
  optedOut: boolean;
  isLead: boolean;
  avoidFromHour: number | null;
  avoidToHour: number | null;
  allowOutsideHours: boolean;
  pausedUntil: string | null;
  pauseReason: string | null;
  /** The customer asked for no more messages at all. A person must clear it. */
  contactStopped: boolean;
  /** Someone else answered on this number. A person must clear it. */
  numberBlocked: boolean;
}

export interface PaymentRecord {
  id: string;
  loanId: string;
  amountPaise: number;
  reference: string;
  paidAt: string;
  source: 'lender' | 'recorded';
}

export interface PromiseRecord {
  id: string;
  conversationId: string;
  loanId: string;
  amountPaise: number;
  payBy: string;
  method: PromiseMethod;
  status: PromiseStatus;
  createdAt: string;
}

export interface Loan {
  id: string;
  customerId: string;
  last4: string;
  amountDuePaise: number;
  dueDate: string;
  lateFeePaise: number;
  disputed: boolean;
  openPromise: PromiseRecord | null;
}

export interface ContactRecord {
  id: string;
  customerId: string;
  conversationId: string | null;
  campaign: Campaign;
  createdAt: string;
  content: string;
  allowed: boolean;
  reason: ContactBlockReason | null;
}

export interface Conversation {
  id: string;
  customerId: string;
  loanId: string | null;
  campaign: Campaign;
  language: Language;
  verified: boolean;
  failedVerifications: number;
  verificationLocked: boolean;
  guidanceVersion: number;
  status: ConversationStatus;
  endedReason: EndedReason | null;
  /** Goes up each time identity is confirmed or withdrawn. Each value is a separate Kuralle session. */
  sessionNumber: number;
  startedAt: string;
}

/** What decides whether a lead is due a sales message. */
export interface SalesHistory {
  leadSubmitted: boolean;
  followUpDate: string | null;
  lastContactAt: string | null;
}

export interface StoredMessage {
  id: string;
  conversationId: string;
  direction: MessageDirection;
  text: string;
  createdAt: string;
  replyTo: string | null;
  /** Written while identity was confirmed, so it may contain account details. */
  afterVerification: boolean;
}

export interface ToolActionRecord {
  id: string;
  conversationId: string;
  messageId: string | null;
  toolName: string;
  argsJson: string;
  resultJson: string;
  createdAt: string;
}

export interface CaseRecord {
  id: string;
  customerId: string;
  conversationId: string;
  kind: string;
  details: string;
  status: 'open' | 'closed';
  createdAt: string;
}

export interface Product {
  id: string;
  name: string;
  minAmountPaise: number;
  maxAmountPaise: number;
  annualRateBps: number;
  tenureMonths: number;
  processingFeePaise: number;
}

export interface LeadRecord {
  id: string;
  customerId: string;
  productId: string;
  amountPaise: number;
  monthlyIncomePaise: number;
  employment: string;
  conversationId: string;
  createdAt: string;
}

export interface GuidanceNote {
  id: string;
  text: string;
  citedConversationIds: string[];
  status: GuidanceStatus;
  version: number | null;
  reviewer: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export const COMPANY = {
  name: 'Sahaj Finance',
  senderName: 'Priya Nair',
  senderRole: 'Customer Care',
  senderPhone: '+91 55500 10000',
  senderEmail: 'care@sahaj-finance.example',
  groName: 'Arjun Mehta',
  groEmail: 'gro@sahaj-finance.example',
  groPhone: '+91 55500 10001',
  groAddress: 'Sahaj Finance, 12 MG Road, Bengaluru 560001',
} as const;

export const GENERIC_VERIFY_FAILURE =
  'The details could not be matched. Check them and try again.';

export const VERIFY_LOCKED = 'Verification cannot continue on this conversation.';

export const VERIFY_REQUIRED = 'Identity must be verified before this action.';

export function rupeesToPaise(rupees: number): number {
  return Math.round(rupees * 100);
}

export function formatPaise(paise: number): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(paise / 100);
}

export function hasAtMostTwoDecimals(value: number): boolean {
  if (!Number.isFinite(value)) return false;
  return Math.abs(value * 100 - Math.round(value * 100)) < 1e-6;
}

export function isIsoDate(value: string): boolean {
  if (value.length !== 10) return false;
  if (value[4] !== '-' || value[7] !== '-') return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const utc = Date.UTC(year, month - 1, day);
  const check = new Date(utc);
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
}

export class HttpError extends Error {
  readonly status: 400 | 404 | 409 | 502;
  constructor(status: HttpError['status'], message: string) {
    super(message);
    this.status = status;
    this.name = 'HttpError';
  }
}
