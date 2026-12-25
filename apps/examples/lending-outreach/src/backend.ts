import type {
  Campaign,
  CaseRecord,
  ContactBlockReason,
  ContactRecord,
  Conversation,
  Customer,
  GuidanceNote,
  GuidanceStatus,
  HardshipKind,
  Language,
  LeadRecord,
  Loan,
  PaymentRecord,
  Product,
  PromiseMethod,
  PromiseRecord,
  StoredMessage,
  SalesHistory,
  ToolActionRecord,
} from './types.js';

export interface StartOutreachInput {
  conversationId: string;
  customerId: string;
  loanId: string | null;
  campaign: Campaign;
  language: Language;
  guidanceVersion: number;
  startedAt: string;
  template: string;
  contactId: string;
  messageId: string;
}

export interface RecordPaymentInput {
  loanId: string;
  amountPaise: number;
  reference: string;
  paidAt: string;
}

export interface RecordPromiseInput {
  conversationId: string;
  loanId: string;
  amountPaise: number;
  payBy: string;
  method: PromiseMethod;
  createdAt: string;
}

export interface SubmitLeadInput {
  conversationId: string;
  productId: string;
  amountPaise: number;
  monthlyIncomePaise: number;
  employment: string;
  createdAt: string;
}

export interface AnalyticsSlice {
  campaign: Campaign;
  language: Language;
  guidanceVersion: number;
  contacted: number;
  replied: number;
  verified: number;
  promisesMade: number;
  promisesKept: number;
  promisesBroken: number;
  amountPromisedPaise: number;
  amountCollectedAfterContactPaise: number;
  disputes: number;
  hardship: number;
  humanRequests: number;
  leads: number;
  optOuts: number;
  replyRate: number | null;
  verifyRate: number | null;
  keepRate: number | null;
}

export interface AnalyticsReport {
  slices: AnalyticsSlice[];
  blockedByReason: Record<ContactBlockReason, number>;
}

/** Integration seam: swap SqliteLendingBackend for the lender's own systems. */
export interface LendingBackend {
  listCustomers(): Promise<Customer[]>;
  getCustomer(id: string): Promise<Customer | undefined>;
  listLoans(customerId: string): Promise<Loan[]>;
  listProducts(): Promise<Product[]>;
  getProduct(id: string): Promise<Product | undefined>;

  recentContacts(customerId: string, sinceIso: string): Promise<ContactRecord[]>;
  salesHistory(customerId: string): Promise<SalesHistory>;
  findOpenConversation(customerId: string): Promise<Conversation | undefined>;
  getConversation(id: string): Promise<Conversation | undefined>;
  listConversations(): Promise<Conversation[]>;
  listMessages(conversationId: string): Promise<StoredMessage[]>;
  listToolActions(conversationId: string): Promise<ToolActionRecord[]>;

  /** Marks each open promise kept once enough is paid, or broken once its date has passed. */
  settlePromises(today: string): Promise<void>;
  /** Closes conversations with no message since `cutoffIso` and withdraws their identity check. */
  closeIdleConversations(cutoffIso: string): Promise<void>;
  /** Kept once per customer, campaign, reason and day, however often outreach runs. */
  recordBlockedAttempt(input: {
    customerId: string;
    campaign: Campaign;
    day: string;
    createdAt: string;
    reason: ContactBlockReason;
  }): Promise<void>;
  /** Stores the conversation, the contact record and the opening message together, or none of them. */
  startOutreach(input: StartOutreachInput): Promise<Conversation>;

  /** Stores a customer message and reopens a conversation that had gone idle. */
  receiveInbound(input: { id: string; conversationId: string; text: string; createdAt: string }): Promise<void>;
  recordReply(input: {
    id: string;
    conversationId: string;
    replyTo: string;
    text: string;
    createdAt: string;
    afterVerification: boolean;
  }): Promise<void>;
  insertToolAction(input: {
    conversationId: string;
    messageId: string;
    toolName: string;
    args: unknown;
    result: unknown;
    createdAt: string;
  }): Promise<void>;

  verifyIdentity(input: {
    conversationId: string;
    yearOfBirth: number;
    accountLast4: string;
    verifiedAt: string;
  }): Promise<{ ok: true } | { ok: false; locked: boolean }>;

  getAccount(loanId: string, today: string): Promise<{
    amountDuePaise: number;
    dueDate: string;
    daysOverdue: number;
    lateFeePaise: number;
    recentPayments: PaymentRecord[];
    openPromise: PromiseRecord | null;
  } | undefined>;

  listPayments(loanId: string): Promise<PaymentRecord[]>;
  /** Opens one case per loan and reference, however often the customer repeats it. */
  recordPaymentClaim(input: {
    conversationId: string;
    loanId: string;
    reference: string;
    claimedAt: string;
  }): Promise<{ caseId: string }>;
  recordLenderPayment(input: RecordPaymentInput): Promise<{ duplicate: boolean; payment: PaymentRecord }>;

  paymentLink(input: {
    conversationId: string;
    amountPaise: number;
    createdAt: string;
  }): Promise<string>;

  raiseDispute(input: {
    conversationId: string;
    loanId: string;
    category: string;
    details: string;
    createdAt: string;
  }): Promise<CaseRecord>;

  reportHardship(input: {
    conversationId: string;
    kind: HardshipKind;
    details: string;
    pausedUntil: string;
    createdAt: string;
  }): Promise<CaseRecord>;

  reportWrongPerson(input: {
    conversationId: string;
    createdAt: string;
  }): Promise<CaseRecord>;

  stopContact(input: { conversationId: string; createdAt: string }): Promise<CaseRecord>;

  setContactPreference(input: {
    conversationId: string;
    avoidFromHour?: number;
    avoidToHour?: number;
    allowOutsideHours?: boolean;
  }): Promise<Customer>;

  requestHuman(input: {
    conversationId: string;
    reason: string;
    createdAt: string;
  }): Promise<CaseRecord>;

  /** Replaces any other open promise on the loan. Repeating the same promise changes nothing. */
  recordPromise(input: RecordPromiseInput): Promise<PromiseRecord>;
  listPromises(loanId: string): Promise<PromiseRecord[]>;

  optOut(input: { conversationId: string; createdAt: string }): Promise<void>;
  scheduleFollowUp(input: {
    conversationId: string;
    date: string;
    createdAt: string;
  }): Promise<void>;
  /** One enquiry per customer and product. Submitting again updates it. */
  submitLead(input: SubmitLeadInput): Promise<LeadRecord>;
  listLeads(): Promise<LeadRecord[]>;
  listCases(conversationId?: string): Promise<CaseRecord[]>;

  currentGuidanceVersion(): Promise<number>;
  guidanceTextForVersion(version: number): Promise<string>;
  listGuidance(): Promise<GuidanceNote[]>;
  insertProposedGuidance(notes: Array<{
    text: string;
    citedConversationIds: string[];
    createdAt: string;
  }>): Promise<GuidanceNote[]>;
  resolveGuidance(input: {
    id: string;
    status: Exclude<GuidanceStatus, 'proposed'>;
    reviewer: string;
    resolvedAt: string;
  }): Promise<GuidanceNote>;

  /** Ended conversations, and open ones that already have an outcome. Newest first. */
  listFinishedConversations(): Promise<Array<{
    conversation: Conversation;
    messages: StoredMessage[];
    outcome: string;
  }>>;

  computeAnalytics(): Promise<AnalyticsReport>;
}
