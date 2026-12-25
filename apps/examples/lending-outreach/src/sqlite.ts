import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { Database, type SQLQueryBindings } from 'bun:sqlite';
import type {
  AnalyticsReport,
  AnalyticsSlice,
  LendingBackend,
  RecordPromiseInput,
  StartOutreachInput,
  SubmitLeadInput,
} from './backend.js';
import { addIstDays, istDateString, istDaysBetween } from './contact-policy.js';
import type {
  Campaign,
  CaseRecord,
  Clock,
  ContactBlockReason,
  ContactRecord,
  Conversation,
  Customer,
  EndedReason,
  GuidanceNote,
  HardshipKind,
  Language,
  LeadRecord,
  Loan,
  PaymentRecord,
  Product,
  PromiseMethod,
  PromiseRecord,
  PromiseStatus,
  StoredMessage,
  SalesHistory,
  ToolActionRecord,
} from './types.js';
import { HttpError, rupeesToPaise } from './types.js';

export const DEMO = {
  hindiPreDue: {
    id: 'cust-hi-predue',
    name: 'Meera Sharma',
    phone: '+91 55501 10001',
    language: 'hi' as const,
    yearOfBirth: 1984,
    loanId: 'loan-hi-predue',
    last4: '1001',
    amountRupees: 8_200,
  },
  englishPreDue: {
    id: 'cust-en-predue',
    name: 'James Okonkwo',
    phone: '+91 55501 10002',
    language: 'en' as const,
    yearOfBirth: 1979,
    loanId: 'loan-en-predue',
    last4: '1002',
    amountRupees: 5_400,
  },
  hindiPostDue: {
    id: 'cust-hi-postdue',
    name: 'Kavita Reddy',
    phone: '+91 55501 10003',
    language: 'hi' as const,
    yearOfBirth: 1988,
    loanId: 'loan-hi-postdue',
    last4: '4821',
    amountRupees: 12_450,
  },
  hinglishPostDue: {
    id: 'cust-hinglish',
    name: 'Rohan Gupta',
    phone: '+91 55501 10004',
    language: 'hi' as const,
    yearOfBirth: 1991,
    loanId: 'loan-hinglish',
    last4: '7730',
    amountRupees: 9_800,
  },
  openPromise: {
    id: 'cust-open-promise',
    name: 'Anita Desai',
    phone: '+91 55501 10005',
    language: 'en' as const,
    yearOfBirth: 1982,
    loanId: 'loan-open-promise',
    last4: '2218',
    amountRupees: 15_000,
  },
  disputed: {
    id: 'cust-disputed',
    name: 'Vikram Iyer',
    phone: '+91 55501 10006',
    language: 'en' as const,
    yearOfBirth: 1975,
    loanId: 'loan-disputed',
    last4: '6644',
    amountRupees: 22_000,
  },
  bereavement: {
    id: 'cust-bereavement',
    name: 'Farhan Qureshi',
    phone: '+91 55501 10007',
    language: 'hi' as const,
    yearOfBirth: 1986,
    loanId: 'loan-bereavement',
    last4: '9090',
    amountRupees: 11_200,
  },
  leadHi: {
    id: 'cust-lead-hi',
    name: 'Sneha Kulkarni',
    phone: '+91 55501 10008',
    language: 'hi' as const,
    yearOfBirth: 1993,
  },
  leadEn: {
    id: 'cust-lead-en',
    name: 'Daniel Chen',
    phone: '+91 55501 10009',
    language: 'en' as const,
    yearOfBirth: 1989,
  },
  optedOut: {
    id: 'cust-opted-out',
    name: 'Priyanka Bose',
    phone: '+91 55501 10010',
    language: 'en' as const,
    yearOfBirth: 1990,
  },
  leadOverdue: {
    id: 'cust-lead-overdue',
    name: 'Amit Joshi',
    phone: '+91 55501 10011',
    language: 'hi' as const,
    yearOfBirth: 1980,
    loanId: 'loan-lead-overdue',
    last4: '3344',
    amountRupees: 18_600,
  },
} as const;

interface CustomerRow {
  id: string;
  name: string;
  phone: string;
  language: Language;
  year_of_birth: number;
  marketing_consent: number;
  opted_out: number;
  is_lead: number;
  avoid_from_hour: number | null;
  avoid_to_hour: number | null;
  allow_outside_hours: number;
  paused_until: string | null;
  pause_reason: string | null;
  contact_stopped: number;
  number_blocked: number;
}

interface LoanRow {
  id: string;
  customer_id: string;
  last4: string;
  amount_due_paise: number;
  due_date: string;
  late_fee_paise: number;
  disputed: number;
}

interface PromiseRow {
  id: string;
  conversation_id: string;
  loan_id: string;
  amount_paise: number;
  pay_by: string;
  method: PromiseMethod;
  status: PromiseStatus;
  created_at: string;
}

interface PaymentRow {
  id: string;
  loan_id: string;
  amount_paise: number;
  reference: string;
  paid_at: string;
  source: 'lender' | 'recorded';
}

interface ConversationRow {
  id: string;
  customer_id: string;
  loan_id: string | null;
  campaign: Campaign;
  language: Language;
  verified: number;
  failed_verifications: number;
  verification_locked: number;
  guidance_version: number;
  first_verified_at: string | null;
  session_number: number;
  status: 'open' | 'ended';
  ended_reason: EndedReason | null;
  started_at: string;
}

export class SqliteLendingBackend implements LendingBackend {
  readonly database: Database;

  constructor(path = ':memory:', clock: Clock = () => new Date()) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.database = new Database(path, { create: true, strict: true });
    this.database.run('PRAGMA foreign_keys = ON');
    this.database.run('PRAGMA busy_timeout = 5000');
    if (path !== ':memory:') this.database.run('PRAGMA journal_mode = WAL');
    this.migrate();
    this.seed(clock);
  }

  close(): void {
    this.database.close();
  }

  async listCustomers(): Promise<Customer[]> {
    return this.database
      .query<CustomerRow, []>('SELECT * FROM customers ORDER BY id')
      .all()
      .map(customerFromRow);
  }

  async getCustomer(id: string): Promise<Customer | undefined> {
    const row = this.database.query<CustomerRow, [string]>('SELECT * FROM customers WHERE id = ?').get(id);
    return row ? customerFromRow(row) : undefined;
  }

  async listLoans(customerId: string): Promise<Loan[]> {
    const rows = this.database
      .query<LoanRow, [string]>('SELECT * FROM loans WHERE customer_id = ? ORDER BY due_date')
      .all(customerId);
    return rows.map((row) => this.loanFromRow(row));
  }

  async listProducts(): Promise<Product[]> {
    return this.database
      .query<ProductRow, []>('SELECT * FROM products ORDER BY min_amount_paise')
      .all()
      .map(productFromRow);
  }

  async getProduct(id: string): Promise<Product | undefined> {
    const row = this.database.query<ProductRow, [string]>('SELECT * FROM products WHERE id = ?').get(id);
    return row ? productFromRow(row) : undefined;
  }

  async recentContacts(customerId: string, sinceIso: string): Promise<ContactRecord[]> {
    return this.database
      .query<ContactRow, [string, string]>(
        'SELECT * FROM contacts WHERE customer_id = ? AND created_at >= ? ORDER BY created_at',
      )
      .all(customerId, sinceIso)
      .map(contactFromRow);
  }

  async findOpenConversation(customerId: string): Promise<Conversation | undefined> {
    const row = this.database
      .query<ConversationRow, [string]>(
        "SELECT * FROM conversations WHERE customer_id = ? AND status = 'open' LIMIT 1",
      )
      .get(customerId);
    return row ? conversationFromRow(row) : undefined;
  }

  async getConversation(id: string): Promise<Conversation | undefined> {
    const row = this.database
      .query<ConversationRow, [string]>('SELECT * FROM conversations WHERE id = ?')
      .get(id);
    return row ? conversationFromRow(row) : undefined;
  }

  async listConversations(): Promise<Conversation[]> {
    return this.database
      .query<ConversationRow, []>('SELECT * FROM conversations ORDER BY started_at DESC')
      .all()
      .map(conversationFromRow);
  }

  async listMessages(conversationId: string): Promise<StoredMessage[]> {
    return this.database
      .query<MessageRow, [string]>(
        'SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at, rowid',
      )
      .all(conversationId)
      .map(messageFromRow);
  }

  async salesHistory(customerId: string): Promise<SalesHistory> {
    const lead = this.database
      .query<{ id: string }, [string]>('SELECT id FROM leads WHERE customer_id = ? LIMIT 1')
      .get(customerId);
    const followUp = this.database
      .query<{ follow_up_date: string }, [string]>(
        'SELECT follow_up_date FROM follow_ups WHERE customer_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
      )
      .get(customerId);
    const contact = this.database
      .query<{ created_at: string }, [string]>(
        `SELECT created_at FROM contacts WHERE customer_id = ? AND campaign = 'sales' AND allowed = 1
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(customerId);
    return {
      leadSubmitted: Boolean(lead),
      followUpDate: followUp?.follow_up_date ?? null,
      lastContactAt: contact?.created_at ?? null,
    };
  }

  async listToolActions(conversationId: string): Promise<ToolActionRecord[]> {
    return this.database
      .query<ToolActionRow, [string]>(
        'SELECT * FROM tool_actions WHERE conversation_id = ? ORDER BY created_at, rowid',
      )
      .all(conversationId)
      .map(toolActionFromRow);
  }

  async settlePromises(today: string): Promise<void> {
    this.database.transaction(() => this.settle(today)).immediate();
  }

  private settle(today: string): void {
    const open = this.database.query<PromiseRow, []>("SELECT * FROM promises WHERE status = 'open'").all();
    for (const row of open) {
      const paid = this.database
        .query<{ total: number }, [string, string]>(
          'SELECT COALESCE(SUM(amount_paise), 0) AS total FROM payments WHERE loan_id = ? AND paid_at >= ?',
        )
        .get(row.loan_id, row.created_at)?.total ?? 0;
      if (paid >= row.amount_paise) this.run("UPDATE promises SET status = 'kept' WHERE id = ?", row.id);
      else if (row.pay_by < today) this.run("UPDATE promises SET status = 'broken' WHERE id = ?", row.id);
    }
  }

  async closeIdleConversations(cutoffIso: string): Promise<void> {
    this.run(
      `UPDATE conversations
       SET status = 'ended', ended_reason = 'idle', session_number = session_number + verified, verified = 0
       WHERE status = 'open'
         AND (SELECT MAX(created_at) FROM messages WHERE conversation_id = conversations.id) <= ?`,
      cutoffIso,
    );
  }

  async recordBlockedAttempt(input: {
    customerId: string;
    campaign: Campaign;
    day: string;
    createdAt: string;
    reason: ContactBlockReason;
  }): Promise<void> {
    this.run(
      `INSERT OR IGNORE INTO contacts (id, customer_id, conversation_id, campaign, created_at, content, allowed, reason)
       VALUES (?, ?, NULL, ?, ?, '', 0, ?)`,
      `blocked-${input.customerId}-${input.campaign}-${input.reason}-${input.day}`,
      input.customerId,
      input.campaign,
      input.createdAt,
      input.reason,
    );
  }

  async startOutreach(input: StartOutreachInput): Promise<Conversation> {
    return this.database.transaction(() => {
      this.run(
        `INSERT INTO conversations (
           id, customer_id, loan_id, campaign, language, guidance_version, status, started_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'open', ?)`,
        input.conversationId,
        input.customerId,
        input.loanId,
        input.campaign,
        input.language,
        input.guidanceVersion,
        input.startedAt,
      );
      this.run(
        `INSERT INTO contacts (id, customer_id, conversation_id, campaign, created_at, content, allowed, reason)
         VALUES (?, ?, ?, ?, ?, ?, 1, NULL)`,
        input.contactId,
        input.customerId,
        input.conversationId,
        input.campaign,
        input.startedAt,
        input.template,
      );
      this.run(
        `INSERT INTO messages (id, conversation_id, direction, text, created_at, reply_to)
         VALUES (?, ?, 'outbound', ?, ?, NULL)`,
        input.messageId,
        input.conversationId,
        input.template,
        input.startedAt,
      );
      return this.mustConversation(input.conversationId);
    }).immediate();
  }

  async receiveInbound(input: {
    id: string;
    conversationId: string;
    text: string;
    createdAt: string;
  }): Promise<void> {
    this.database.transaction(() => {
      const conversation = this.mustConversation(input.conversationId);
      this.run(
        `INSERT INTO messages (id, conversation_id, direction, text, created_at, reply_to, after_verification)
         VALUES (?, ?, 'inbound', ?, ?, NULL, ?)`,
        input.id,
        input.conversationId,
        input.text,
        input.createdAt,
        conversation.verified ? 1 : 0,
      );
      // A newer conversation, or a wrong number, keeps this one closed. The customer is still answered.
      this.run(
        `UPDATE conversations SET status = 'open', ended_reason = NULL
         WHERE id = ? AND ended_reason = 'idle'
           AND NOT EXISTS (SELECT 1 FROM conversations WHERE customer_id = ? AND status = 'open')`,
        input.conversationId,
        conversation.customerId,
      );
    }).immediate();
  }

  async recordReply(input: {
    id: string;
    conversationId: string;
    replyTo: string;
    text: string;
    createdAt: string;
    afterVerification: boolean;
  }): Promise<void> {
    this.run(
      `INSERT INTO messages (id, conversation_id, direction, text, created_at, reply_to, after_verification)
       VALUES (?, ?, 'outbound', ?, ?, ?, ?)`,
      input.id,
      input.conversationId,
      input.text,
      input.createdAt,
      input.replyTo,
      input.afterVerification ? 1 : 0,
    );
  }

  async insertToolAction(input: {
    conversationId: string;
    messageId: string;
    toolName: string;
    args: unknown;
    result: unknown;
    createdAt: string;
  }): Promise<void> {
    this.run(
      `INSERT INTO tool_actions (id, conversation_id, message_id, tool_name, args_json, result_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      crypto.randomUUID(),
      input.conversationId,
      input.messageId,
      input.toolName,
      JSON.stringify(input.args ?? null),
      JSON.stringify(input.result ?? null),
      input.createdAt,
    );
  }

  async verifyIdentity(input: {
    conversationId: string;
    yearOfBirth: number;
    accountLast4: string;
    verifiedAt: string;
  }): Promise<{ ok: true } | { ok: false; locked: boolean }> {
    return this.database.transaction(() => {
      const conversation = this.mustConversation(input.conversationId);
      if (conversation.verificationLocked) return { ok: false as const, locked: true };
      if (conversation.verified) return { ok: true as const };

      const customer = this.mustCustomer(conversation.customerId);
      const loan = conversation.loanId ? this.database
        .query<LoanRow, [string]>('SELECT * FROM loans WHERE id = ?')
        .get(conversation.loanId) : undefined;
      const matches =
        customer.yearOfBirth === input.yearOfBirth && !!loan && loan.last4 === input.accountLast4;

      if (matches) {
        this.run(
          `UPDATE conversations
           SET verified = 1, failed_verifications = 0, session_number = session_number + 1,
               first_verified_at = COALESCE(first_verified_at, ?)
           WHERE id = ?`,
          input.verifiedAt,
          input.conversationId,
        );
        return { ok: true as const };
      }

      const failed = conversation.failedVerifications + 1;
      const locked = failed >= 3 ? 1 : 0;
      this.run(
        'UPDATE conversations SET failed_verifications = ?, verification_locked = ? WHERE id = ?',
        failed,
        locked,
        input.conversationId,
      );
      return { ok: false as const, locked: locked === 1 };
    }).immediate();
  }

  async getAccount(loanId: string, today: string) {
    const loan = this.database.query<LoanRow, [string]>('SELECT * FROM loans WHERE id = ?').get(loanId);
    if (!loan) return undefined;
    const recentPayments = this.database
      .query<PaymentRow, [string]>(
        'SELECT * FROM payments WHERE loan_id = ? ORDER BY paid_at DESC LIMIT 8',
      )
      .all(loan.id)
      .map(paymentFromRow);
    return {
      amountDuePaise: loan.amount_due_paise,
      dueDate: loan.due_date,
      daysOverdue: loan.due_date < today ? istDaysBetween(loan.due_date, today) : 0,
      lateFeePaise: loan.late_fee_paise,
      recentPayments,
      openPromise: this.openPromiseForLoan(loan.id),
    };
  }

  async listPayments(loanId: string): Promise<PaymentRecord[]> {
    return this.database
      .query<PaymentRow, [string]>('SELECT * FROM payments WHERE loan_id = ? ORDER BY paid_at')
      .all(loanId)
      .map(paymentFromRow);
  }

  async recordPaymentClaim(input: {
    conversationId: string;
    loanId: string;
    reference: string;
    claimedAt: string;
  }): Promise<{ caseId: string }> {
    return this.database.transaction(() => {
      const existing = this.database
        .query<{ case_id: string }, [string, string]>(
          'SELECT case_id FROM payment_claims WHERE loan_id = ? AND reference = ?',
        )
        .get(input.loanId, input.reference);
      if (existing) return { caseId: existing.case_id };
      const opened = this.openCase({
        conversation: this.mustConversation(input.conversationId),
        kind: 'payment_claim',
        details: `Customer says they paid. Reference: ${input.reference}`,
        createdAt: input.claimedAt,
      });
      this.run(
        `INSERT INTO payment_claims (loan_id, reference, conversation_id, case_id, claimed_at) VALUES (?, ?, ?, ?, ?)`,
        input.loanId,
        input.reference,
        input.conversationId,
        opened.id,
        input.claimedAt,
      );
      return { caseId: opened.id };
    }).immediate();
  }

  async recordLenderPayment(input: {
    loanId: string;
    amountPaise: number;
    reference: string;
    paidAt: string;
  }): Promise<{ duplicate: boolean; payment: PaymentRecord }> {
    return this.database.transaction(() => {
      const existing = this.database
        .query<PaymentRow, [string]>('SELECT * FROM payments WHERE reference = ?')
        .get(input.reference);
      if (existing) {
        if (existing.amount_paise !== input.amountPaise || existing.loan_id !== input.loanId) {
          throw new HttpError(409, 'This payment reference was already used for a different amount or loan.');
        }
        return { duplicate: true, payment: paymentFromRow(existing) };
      }
      if (!this.database.query('SELECT id FROM loans WHERE id = ?').get(input.loanId)) {
        throw new HttpError(404, 'Loan not found.');
      }
      const id = crypto.randomUUID();
      this.run(
        `INSERT INTO payments (id, loan_id, amount_paise, reference, paid_at, source)
         VALUES (?, ?, ?, ?, ?, 'lender')`,
        id,
        input.loanId,
        input.amountPaise,
        input.reference,
        input.paidAt,
      );
      this.run(
        `UPDATE loans SET amount_due_paise = MAX(0, amount_due_paise - ?) WHERE id = ?`,
        input.amountPaise,
        input.loanId,
      );
      const payment = this.database.query<PaymentRow, [string]>('SELECT * FROM payments WHERE id = ?').get(id);
      if (!payment) throw new Error('Payment insert failed.');
      this.settle(istDateString(new Date(input.paidAt)));
      return { duplicate: false, payment: paymentFromRow(payment) };
    }).immediate();
  }

  async paymentLink(input: {
    conversationId: string;
    amountPaise: number;
    createdAt: string;
  }): Promise<string> {
    const existing = this.database
      .query<{ url: string }, [string, number]>(
        'SELECT url FROM payment_links WHERE conversation_id = ? AND amount_paise = ?',
      )
      .get(input.conversationId, input.amountPaise);
    if (existing) return existing.url;
    const url = `https://pay.sahaj-finance.example/c/${input.conversationId}/${input.amountPaise}`;
    this.run(
      `INSERT INTO payment_links (conversation_id, amount_paise, url, created_at) VALUES (?, ?, ?, ?)`,
      input.conversationId,
      input.amountPaise,
      url,
      input.createdAt,
    );
    return url;
  }

  async raiseDispute(input: {
    conversationId: string;
    loanId: string;
    category: string;
    details: string;
    createdAt: string;
  }): Promise<CaseRecord> {
    return this.database.transaction(() => {
      const conversation = this.mustConversation(input.conversationId);
      this.run('UPDATE loans SET disputed = 1 WHERE id = ?', input.loanId);
      return this.openCase({
        conversation,
        kind: `dispute:${input.category}`,
        details: input.details,
        createdAt: input.createdAt,
      });
    }).immediate();
  }

  async reportHardship(input: {
    conversationId: string;
    kind: HardshipKind;
    details: string;
    pausedUntil: string;
    createdAt: string;
  }): Promise<CaseRecord> {
    return this.database.transaction(() => {
      const conversation = this.mustConversation(input.conversationId);
      // A later, shorter pause must not cut an earlier one short.
      this.run(
        `UPDATE customers SET paused_until = ?, pause_reason = ?
         WHERE id = ? AND (paused_until IS NULL OR paused_until < ?)`,
        input.pausedUntil,
        input.kind,
        conversation.customerId,
        input.pausedUntil,
      );
      return this.openCase({
        conversation,
        kind: `hardship:${input.kind}`,
        details: input.details,
        createdAt: input.createdAt,
      });
    }).immediate();
  }

  async reportWrongPerson(input: {
    conversationId: string;
    createdAt: string;
  }): Promise<CaseRecord> {
    return this.database.transaction(() => {
      const conversation = this.mustConversation(input.conversationId);
      const { phone } = this.mustCustomer(conversation.customerId);
      this.run('UPDATE customers SET number_blocked = 1 WHERE phone = ?', phone);
      this.run(
        `UPDATE conversations
         SET status = 'ended', ended_reason = 'wrong_person', verification_locked = 1,
             session_number = session_number + verified, verified = 0
         WHERE id = ?`,
        input.conversationId,
      );
      return this.openCase({
        conversation,
        kind: 'wrong_person',
        details: 'Someone other than the customer is on this number.',
        createdAt: input.createdAt,
      });
    }).immediate();
  }

  async stopContact(input: { conversationId: string; createdAt: string }): Promise<CaseRecord> {
    return this.database.transaction(() => {
      const conversation = this.mustConversation(input.conversationId);
      const { phone } = this.mustCustomer(conversation.customerId);
      this.run('UPDATE customers SET contact_stopped = 1 WHERE phone = ?', phone);
      return this.openCase({
        conversation,
        kind: 'stop_contact',
        details: 'Asked us to stop all messages.',
        createdAt: input.createdAt,
      });
    }).immediate();
  }

  async setContactPreference(input: {
    conversationId: string;
    avoidFromHour?: number;
    avoidToHour?: number;
    allowOutsideHours?: boolean;
  }): Promise<Customer> {
    const { customerId } = this.mustConversation(input.conversationId);
    this.run(
      `UPDATE customers
       SET avoid_from_hour = COALESCE(?, avoid_from_hour),
           avoid_to_hour = COALESCE(?, avoid_to_hour),
           allow_outside_hours = COALESCE(?, allow_outside_hours)
       WHERE id = ?`,
      input.avoidFromHour ?? null,
      input.avoidToHour ?? null,
      input.allowOutsideHours === undefined ? null : Number(input.allowOutsideHours),
      customerId,
    );
    return this.mustCustomer(customerId);
  }

  async requestHuman(input: {
    conversationId: string;
    reason: string;
    createdAt: string;
  }): Promise<CaseRecord> {
    return this.database.transaction(() =>
      this.openCase({
        conversation: this.mustConversation(input.conversationId),
        kind: 'human',
        details: input.reason,
        createdAt: input.createdAt,
      }),
    ).immediate();
  }

  async recordPromise(input: RecordPromiseInput): Promise<PromiseRecord> {
    return this.database.transaction(() => {
      const same = this.database
        .query<PromiseRow, [string, number, string]>(
          `SELECT * FROM promises
           WHERE conversation_id = ? AND amount_paise = ? AND pay_by = ? AND status IN ('open', 'kept')`,
        )
        .get(input.conversationId, input.amountPaise, input.payBy);
      if (same) {
        this.run('UPDATE promises SET method = ? WHERE id = ?', input.method, same.id);
        return promiseFromRow({ ...same, method: input.method });
      }
      this.run("UPDATE promises SET status = 'replaced' WHERE loan_id = ? AND status = 'open'", input.loanId);
      const id = crypto.randomUUID();
      this.run(
        `INSERT INTO promises (id, conversation_id, loan_id, amount_paise, pay_by, method, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'open', ?)`,
        id,
        input.conversationId,
        input.loanId,
        input.amountPaise,
        input.payBy,
        input.method,
        input.createdAt,
      );
      return { id, ...input, status: 'open' as const };
    }).immediate();
  }

  async listPromises(loanId: string): Promise<PromiseRecord[]> {
    return this.database
      .query<PromiseRow, [string]>('SELECT * FROM promises WHERE loan_id = ? ORDER BY created_at')
      .all(loanId)
      .map(promiseFromRow);
  }

  async optOut(input: { conversationId: string; createdAt: string }): Promise<void> {
    this.database.transaction(() => {
      const conversation = this.mustConversation(input.conversationId);
      this.run('UPDATE customers SET opted_out = 1 WHERE id = ?', conversation.customerId);
      this.openCase({
        conversation,
        kind: 'opt_out',
        details: 'Opted out of marketing.',
        createdAt: input.createdAt,
      });
    }).immediate();
  }

  async scheduleFollowUp(input: { conversationId: string; date: string; createdAt: string }): Promise<void> {
    const conversation = this.mustConversation(input.conversationId);
    this.run(
      `INSERT INTO follow_ups (id, customer_id, conversation_id, follow_up_date, created_at) VALUES (?, ?, ?, ?, ?)`,
      crypto.randomUUID(),
      conversation.customerId,
      conversation.id,
      input.date,
      input.createdAt,
    );
  }

  async submitLead(input: SubmitLeadInput): Promise<LeadRecord> {
    const { customerId } = this.mustConversation(input.conversationId);
    const row = this.database
      .query<LeadRow, [string, string, string, number, number, string, string, string]>(
        `INSERT INTO leads (
           id, customer_id, product_id, amount_paise, monthly_income_paise, employment, conversation_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (customer_id, product_id) DO UPDATE SET
           amount_paise = excluded.amount_paise,
           monthly_income_paise = excluded.monthly_income_paise,
           employment = excluded.employment
         RETURNING *`,
      )
      .get(
        customerReference(),
        customerId,
        input.productId,
        input.amountPaise,
        input.monthlyIncomePaise,
        input.employment,
        input.conversationId,
        input.createdAt,
      );
    if (!row) throw new Error('Lead insert failed.');
    return leadFromRow(row);
  }

  async listLeads(): Promise<LeadRecord[]> {
    return this.database.query<LeadRow, []>('SELECT * FROM leads ORDER BY created_at').all().map(leadFromRow);
  }

  async listCases(conversationId?: string): Promise<CaseRecord[]> {
    if (conversationId) {
      return this.database
        .query<CaseRow, [string]>('SELECT * FROM cases WHERE conversation_id = ? ORDER BY created_at')
        .all(conversationId)
        .map(caseFromRow);
    }
    return this.database.query<CaseRow, []>('SELECT * FROM cases ORDER BY created_at').all().map(caseFromRow);
  }

  async currentGuidanceVersion(): Promise<number> {
    return this.database.query<{ v: number }, []>(
      'SELECT COALESCE(MAX(version), 0) AS v FROM guidance_versions',
    ).get()?.v ?? 0;
  }

  async guidanceTextForVersion(version: number): Promise<string> {
    if (version <= 0) return '';
    const notes = this.database
      .query<{ text: string }, [number]>(
        "SELECT text FROM guidance WHERE status = 'approved' AND version IS NOT NULL AND version <= ? ORDER BY version",
      )
      .all(version);
    return notes.map((note) => `- ${note.text}`).join('\n');
  }

  async listGuidance(): Promise<GuidanceNote[]> {
    return this.database
      .query<GuidanceRow, []>('SELECT * FROM guidance ORDER BY created_at')
      .all()
      .map(guidanceFromRow);
  }

  async insertProposedGuidance(notes: Array<{
    text: string;
    citedConversationIds: string[];
    createdAt: string;
  }>): Promise<GuidanceNote[]> {
    this.database.transaction(() => {
      for (const note of notes) {
        this.run(
          `INSERT INTO guidance (id, text, cited_json, status, version, reviewer, created_at, resolved_at)
           VALUES (?, ?, ?, 'proposed', NULL, NULL, ?, NULL)`,
          crypto.randomUUID(),
          note.text,
          JSON.stringify(note.citedConversationIds),
          note.createdAt,
        );
      }
    }).immediate();
    return this.listGuidance();
  }

  async resolveGuidance(input: {
    id: string;
    status: 'approved' | 'rejected';
    reviewer: string;
    resolvedAt: string;
  }): Promise<GuidanceNote> {
    return this.database.transaction(() => {
      const existing = this.database
        .query<GuidanceRow, [string]>('SELECT * FROM guidance WHERE id = ?')
        .get(input.id);
      if (!existing) throw new HttpError(404, 'Guidance note not found.');
      if (existing.status !== 'proposed') throw new HttpError(409, `This note was already ${existing.status}.`);

      let version: number | null = existing.version;
      if (input.status === 'approved') {
        const next = (this.database.query<{ v: number }, []>(
          'SELECT COALESCE(MAX(version), 0) AS v FROM guidance_versions',
        ).get()?.v ?? 0) + 1;
        this.run(
          'INSERT INTO guidance_versions (version, approved_at, reviewer) VALUES (?, ?, ?)',
          next,
          input.resolvedAt,
          input.reviewer,
        );
        version = next;
      }
      this.run(
        'UPDATE guidance SET status = ?, reviewer = ?, resolved_at = ?, version = ? WHERE id = ?',
        input.status,
        input.reviewer,
        input.resolvedAt,
        version,
        input.id,
      );
      const row = this.database.query<GuidanceRow, [string]>('SELECT * FROM guidance WHERE id = ?').get(input.id);
      if (!row) throw new Error('Guidance update failed.');
      return guidanceFromRow(row);
    }).immediate();
  }

  async listFinishedConversations() {
    const conversations = await this.listConversations();
    const finished = [];
    for (const conversation of conversations) {
      const cases = await this.listCases(conversation.id);
      const promises = (conversation.loanId ? await this.listPromises(conversation.loanId) : [])
        .filter((promise) => promise.conversationId === conversation.id && promise.status !== 'replaced');
      const leads = (await this.listLeads()).filter((lead) => lead.conversationId === conversation.id);
      const outcomeParts = [
        ...promises.map((promise) => `promise_${promise.status}`),
        leads.length > 0 ? 'lead' : '',
        cases.some((c) => c.kind.startsWith('dispute')) ? 'dispute' : '',
        cases.some((c) => c.kind.startsWith('hardship')) ? 'hardship' : '',
        cases.some((c) => c.kind === 'human') ? 'human' : '',
        cases.some((c) => c.kind === 'opt_out') ? 'opt_out' : '',
        cases.some((c) => c.kind === 'stop_contact') ? 'stopped' : '',
        cases.some((c) => c.kind === 'wrong_person') ? 'wrong_person' : '',
      ].filter(Boolean);
      if (conversation.status === 'open' && outcomeParts.length === 0) continue;
      finished.push({
        conversation,
        messages: await this.listMessages(conversation.id),
        outcome: outcomeParts.join(',') || 'no_outcome',
      });
    }
    return finished;
  }

  async computeAnalytics(): Promise<AnalyticsReport> {
    const conversations = await this.listConversations();
    const blockedRows = this.database
      .query<{ reason: ContactBlockReason; n: number }, []>(
        `SELECT reason, COUNT(*) AS n FROM contacts WHERE allowed = 0 AND reason IS NOT NULL GROUP BY reason`,
      )
      .all();
    const blockedByReason: Record<ContactBlockReason, number> = {
      outside_hours: 0,
      avoided_time: 0,
      paused: 0,
      stopped: 0,
      number_blocked: 0,
      opted_out: 0,
      contact_cap: 0,
      open_promise: 0,
      open_dispute: 0,
      active_conversation: 0,
    };
    for (const row of blockedRows) blockedByReason[row.reason] = row.n;

    const keyOf = (conversation: Conversation) =>
      `${conversation.campaign}|${conversation.language}|${conversation.guidanceVersion}`;
    const groups = new Map<string, Conversation[]>();
    for (const conversation of conversations) {
      const key = keyOf(conversation);
      const list = groups.get(key) ?? [];
      list.push(conversation);
      groups.set(key, list);
    }

    const slices: AnalyticsSlice[] = [];
    for (const group of groups.values()) {
      const first = group[0]!;
      let replied = 0;
      let verified = 0;
      let promisesMade = 0;
      let promisesKept = 0;
      let promisesBroken = 0;
      let amountPromisedPaise = 0;
      let amountCollectedAfterContactPaise = 0;
      let disputes = 0;
      let hardship = 0;
      let humanRequests = 0;
      let leads = 0;
      let optOuts = 0;

      for (const conversation of group) {
        const messages = await this.listMessages(conversation.id);
        if (messages.some((message) => message.direction === 'inbound')) replied += 1;
        if (this.wasVerified(conversation.id)) verified += 1;
        const cases = await this.listCases(conversation.id);
        disputes += cases.filter((item) => item.kind.startsWith('dispute')).length > 0 ? 1 : 0;
        hardship += cases.filter((item) => item.kind.startsWith('hardship')).length > 0 ? 1 : 0;
        humanRequests += cases.filter((item) => item.kind === 'human').length > 0 ? 1 : 0;
        optOuts += cases.some((item) => item.kind === 'opt_out' || item.kind === 'stop_contact') ? 1 : 0;
        leads += (await this.listLeads()).filter((lead) => lead.conversationId === conversation.id).length;
        if (conversation.loanId) {
          const promises = await this.listPromises(conversation.loanId);
          const ours = promises.filter(
            (promise) => promise.conversationId === conversation.id && promise.status !== 'replaced',
          );
          promisesMade += ours.length;
          promisesKept += ours.filter((promise) => promise.status === 'kept').length;
          promisesBroken += ours.filter((promise) => promise.status === 'broken').length;
          amountPromisedPaise += ours.reduce((sum, promise) => sum + promise.amountPaise, 0);
          amountCollectedAfterContactPaise += this.collectedAfter(conversation);
        }
      }

      const keepDenom = promisesKept + promisesBroken;
      slices.push({
        campaign: first.campaign,
        language: first.language,
        guidanceVersion: first.guidanceVersion,
        contacted: group.length,
        replied,
        verified,
        promisesMade,
        promisesKept,
        promisesBroken,
        amountPromisedPaise,
        amountCollectedAfterContactPaise,
        disputes,
        hardship,
        humanRequests,
        leads,
        optOuts,
        replyRate: group.length === 0 ? null : replied / group.length,
        verifyRate: replied === 0 ? null : verified / replied,
        keepRate: keepDenom === 0 ? null : promisesKept / keepDenom,
      });
    }

    return { slices, blockedByReason };
  }

  /** One open case per conversation and kind. Asking again adds to it. */
  private openCase(input: {
    conversation: Conversation;
    kind: string;
    details: string;
    createdAt: string;
  }): CaseRecord {
    const existing = this.database
      .query<CaseRow, [string, string]>(
        "SELECT * FROM cases WHERE conversation_id = ? AND kind = ? AND status = 'open'",
      )
      .get(input.conversation.id, input.kind);
    if (existing) {
      const details = existing.details.includes(input.details)
        ? existing.details
        : `${existing.details}\n${input.details}`;
      this.run('UPDATE cases SET details = ? WHERE id = ?', details, existing.id);
      return caseFromRow({ ...existing, details });
    }
    const row: CaseRow = {
      id: customerReference(),
      customer_id: input.conversation.customerId,
      conversation_id: input.conversation.id,
      kind: input.kind,
      details: input.details,
      status: 'open',
      created_at: input.createdAt,
    };
    this.run(
      `INSERT INTO cases (id, customer_id, conversation_id, kind, details, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'open', ?)`,
      row.id,
      row.customer_id,
      row.conversation_id,
      row.kind,
      row.details,
      row.created_at,
    );
    return caseFromRow(row);
  }

  private wasVerified(conversationId: string): boolean {
    return Boolean(
      this.database
        .query('SELECT 1 FROM conversations WHERE id = ? AND first_verified_at IS NOT NULL')
        .get(conversationId),
    );
  }

  /** Each payment counts once, for the latest conversation that started before it. */
  private collectedAfter(conversation: Conversation): number {
    return this.database
      .query<{ total: number }, [string, string]>(
        `SELECT COALESCE(SUM(amount_paise), 0) AS total FROM payments
         WHERE loan_id = ? AND ? = (
           SELECT id FROM conversations
           WHERE loan_id = payments.loan_id AND started_at <= payments.paid_at
           ORDER BY started_at DESC LIMIT 1
         )`,
      )
      .get(conversation.loanId ?? '', conversation.id)?.total ?? 0;
  }

  private openPromiseForLoan(loanId: string): PromiseRecord | null {
    const row = this.database
      .query<PromiseRow, [string]>(
        "SELECT * FROM promises WHERE loan_id = ? AND status = 'open' ORDER BY created_at DESC LIMIT 1",
      )
      .get(loanId);
    return row ? promiseFromRow(row) : null;
  }

  private loanFromRow(row: LoanRow): Loan {
    return {
      id: row.id,
      customerId: row.customer_id,
      last4: row.last4,
      amountDuePaise: row.amount_due_paise,
      dueDate: row.due_date,
      lateFeePaise: row.late_fee_paise,
      disputed: row.disputed === 1,
      openPromise: this.openPromiseForLoan(row.id),
    };
  }

  private mustConversation(id: string): Conversation {
    const row = this.database.query<ConversationRow, [string]>('SELECT * FROM conversations WHERE id = ?').get(id);
    if (!row) throw new Error(`Unknown conversation ${id}`);
    return conversationFromRow(row);
  }

  private mustCustomer(id: string): Customer {
    const row = this.database.query<CustomerRow, [string]>('SELECT * FROM customers WHERE id = ?').get(id);
    if (!row) throw new Error(`Unknown customer ${id}`);
    return customerFromRow(row);
  }

  private migrate(): void {
    this.database.run(`
      CREATE TABLE IF NOT EXISTS customers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        phone TEXT NOT NULL,
        language TEXT NOT NULL CHECK (language IN ('en', 'hi')),
        year_of_birth INTEGER NOT NULL,
        marketing_consent INTEGER NOT NULL DEFAULT 0,
        opted_out INTEGER NOT NULL DEFAULT 0,
        is_lead INTEGER NOT NULL DEFAULT 0,
        avoid_from_hour INTEGER,
        avoid_to_hour INTEGER,
        allow_outside_hours INTEGER NOT NULL DEFAULT 0,
        paused_until TEXT,
        pause_reason TEXT,
        contact_stopped INTEGER NOT NULL DEFAULT 0,
        number_blocked INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS loans (
        id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL REFERENCES customers(id),
        last4 TEXT NOT NULL,
        amount_due_paise INTEGER NOT NULL CHECK (amount_due_paise >= 0),
        due_date TEXT NOT NULL,
        late_fee_paise INTEGER NOT NULL DEFAULT 0,
        disputed INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS products (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        min_amount_paise INTEGER NOT NULL,
        max_amount_paise INTEGER NOT NULL,
        annual_rate_bps INTEGER NOT NULL,
        tenure_months INTEGER NOT NULL,
        processing_fee_paise INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL REFERENCES customers(id),
        loan_id TEXT REFERENCES loans(id),
        campaign TEXT NOT NULL CHECK (campaign IN ('pre_due', 'post_due', 'sales')),
        language TEXT NOT NULL CHECK (language IN ('en', 'hi')),
        verified INTEGER NOT NULL DEFAULT 0,
        failed_verifications INTEGER NOT NULL DEFAULT 0,
        verification_locked INTEGER NOT NULL DEFAULT 0,
        guidance_version INTEGER NOT NULL DEFAULT 0,
        first_verified_at TEXT,
        session_number INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL CHECK (status IN ('open', 'ended')),
        ended_reason TEXT CHECK (ended_reason IN ('idle', 'wrong_person')),
        started_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_open_conversation
        ON conversations(customer_id) WHERE status = 'open';
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT NOT NULL,
        conversation_id TEXT NOT NULL REFERENCES conversations(id),
        direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
        text TEXT NOT NULL,
        created_at TEXT NOT NULL,
        reply_to TEXT,
        after_verification INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (conversation_id, id)
      );
      CREATE TABLE IF NOT EXISTS contacts (
        id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL REFERENCES customers(id),
        conversation_id TEXT REFERENCES conversations(id),
        campaign TEXT NOT NULL,
        created_at TEXT NOT NULL,
        content TEXT NOT NULL,
        allowed INTEGER NOT NULL,
        reason TEXT
      );
      CREATE TABLE IF NOT EXISTS payments (
        id TEXT PRIMARY KEY,
        loan_id TEXT NOT NULL REFERENCES loans(id),
        amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
        reference TEXT NOT NULL UNIQUE,
        paid_at TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('lender', 'recorded'))
      );
      CREATE TABLE IF NOT EXISTS payment_claims (
        loan_id TEXT NOT NULL REFERENCES loans(id),
        reference TEXT NOT NULL,
        conversation_id TEXT NOT NULL REFERENCES conversations(id),
        case_id TEXT NOT NULL REFERENCES cases(id),
        claimed_at TEXT NOT NULL,
        PRIMARY KEY (loan_id, reference)
      );
      CREATE TABLE IF NOT EXISTS promises (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id),
        loan_id TEXT NOT NULL REFERENCES loans(id),
        amount_paise INTEGER NOT NULL,
        pay_by TEXT NOT NULL,
        method TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('open', 'kept', 'broken', 'replaced')),
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cases (
        id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL REFERENCES customers(id),
        conversation_id TEXT NOT NULL REFERENCES conversations(id),
        kind TEXT NOT NULL,
        details TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('open', 'closed')),
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS payment_links (
        conversation_id TEXT NOT NULL,
        amount_paise INTEGER NOT NULL,
        url TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (conversation_id, amount_paise)
      );
      CREATE TABLE IF NOT EXISTS leads (
        id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL REFERENCES customers(id),
        product_id TEXT NOT NULL REFERENCES products(id),
        amount_paise INTEGER NOT NULL,
        monthly_income_paise INTEGER NOT NULL,
        employment TEXT NOT NULL,
        conversation_id TEXT NOT NULL REFERENCES conversations(id),
        created_at TEXT NOT NULL,
        UNIQUE (customer_id, product_id)
      );
      CREATE TABLE IF NOT EXISTS follow_ups (
        id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL REFERENCES customers(id),
        conversation_id TEXT NOT NULL REFERENCES conversations(id),
        follow_up_date TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tool_actions (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id),
        message_id TEXT,
        tool_name TEXT NOT NULL,
        args_json TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS guidance_versions (
        version INTEGER PRIMARY KEY,
        approved_at TEXT NOT NULL,
        reviewer TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS guidance (
        id TEXT PRIMARY KEY,
        text TEXT NOT NULL,
        cited_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('proposed', 'approved', 'rejected')),
        version INTEGER,
        reviewer TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );
    `);
  }

  private seed(clock: Clock): void {
    const count = this.database.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM customers').get()?.n ?? 0;
    if (count > 0) return;

    const now = clock();
    const inThree = addIstDays(now, 3);
    const tenAgo = addIstDays(now, -10);
    const inSeven = addIstDays(now, 7);
    const pauseUntil = new Date(now.getTime() + 30 * 86_400_000).toISOString();

    this.database.transaction(() => {
      this.run(
        `INSERT INTO products VALUES
          ('personal-lite', 'Sahaj Personal Lite', ?, ?, 1400, 24, ?),
          ('personal-plus', 'Sahaj Personal Plus', ?, ?, 1200, 36, ?)`,
        rupeesToPaise(50_000),
        rupeesToPaise(200_000),
        rupeesToPaise(999),
        rupeesToPaise(200_000),
        rupeesToPaise(1_000_000),
        rupeesToPaise(1_999),
      );

      const insertCustomer = (
        demo: { id: string; name: string; phone: string; language: Language; yearOfBirth: number },
        extra: {
          marketing?: number;
          optedOut?: number;
          isLead?: number;
          pausedUntil?: string | null;
          pauseReason?: string | null;
        } = {},
      ) => {
        this.run(
          `INSERT INTO customers (
             id, name, phone, language, year_of_birth, marketing_consent, opted_out, is_lead,
             paused_until, pause_reason
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          demo.id,
          demo.name,
          demo.phone,
          demo.language,
          demo.yearOfBirth,
          extra.marketing ?? 0,
          extra.optedOut ?? 0,
          extra.isLead ?? 0,
          extra.pausedUntil ?? null,
          extra.pauseReason ?? null,
        );
      };

      insertCustomer(DEMO.hindiPreDue);
      insertCustomer(DEMO.englishPreDue);
      insertCustomer(DEMO.hindiPostDue);
      insertCustomer(DEMO.hinglishPostDue);
      insertCustomer(DEMO.openPromise);
      insertCustomer(DEMO.disputed);
      insertCustomer(DEMO.bereavement, {
        pausedUntil: pauseUntil,
        pauseReason: 'bereavement',
      });
      insertCustomer(DEMO.leadHi, { marketing: 1, isLead: 1 });
      insertCustomer(DEMO.leadEn, { marketing: 1, isLead: 1 });
      insertCustomer(DEMO.optedOut, { marketing: 1, isLead: 1, optedOut: 1 });
      insertCustomer(DEMO.leadOverdue, { marketing: 1, isLead: 1 });

      const insertLoan = (
        demo: { loanId: string; id: string; last4: string; amountRupees: number },
        dueDate: string,
        lateFee: number,
        disputed = 0,
      ) => {
        this.run(
          'INSERT INTO loans VALUES (?, ?, ?, ?, ?, ?, ?)',
          demo.loanId,
          demo.id,
          demo.last4,
          rupeesToPaise(demo.amountRupees),
          dueDate,
          rupeesToPaise(lateFee),
          disputed,
        );
      };

      insertLoan(DEMO.hindiPreDue, inThree, 0);
      insertLoan(DEMO.englishPreDue, inThree, 0);
      insertLoan(DEMO.hindiPostDue, tenAgo, 450);
      insertLoan(DEMO.hinglishPostDue, tenAgo, 300);
      insertLoan(DEMO.openPromise, tenAgo, 500);
      insertLoan(DEMO.disputed, tenAgo, 800, 1);
      insertLoan(DEMO.bereavement, tenAgo, 400);
      insertLoan(DEMO.leadOverdue, tenAgo, 600);

      this.run(
        `INSERT INTO conversations (
           id, customer_id, loan_id, campaign, language, status, ended_reason, started_at
         ) VALUES ('seed-open-promise', ?, ?, 'post_due', 'en', 'ended', 'idle', ?)`,
        DEMO.openPromise.id,
        DEMO.openPromise.loanId,
        now.toISOString(),
      );
      this.run(
        `INSERT INTO promises VALUES (
           'promise-open', 'seed-open-promise', ?, ?, ?, 'upi', 'open', ?
         )`,
        DEMO.openPromise.loanId,
        rupeesToPaise(DEMO.openPromise.amountRupees),
        inSeven,
        now.toISOString(),
      );
    }).immediate();
  }

  private run(sql: string, ...bindings: SQLQueryBindings[]) {
    return this.database.run(sql, bindings);
  }
}

interface ProductRow {
  id: string;
  name: string;
  min_amount_paise: number;
  max_amount_paise: number;
  annual_rate_bps: number;
  tenure_months: number;
  processing_fee_paise: number;
}

interface ContactRow {
  id: string;
  customer_id: string;
  conversation_id: string | null;
  campaign: Campaign;
  created_at: string;
  content: string;
  allowed: number;
  reason: ContactBlockReason | null;
}

interface MessageRow {
  id: string;
  conversation_id: string;
  direction: 'inbound' | 'outbound';
  text: string;
  created_at: string;
  reply_to: string | null;
  after_verification: number;
}

interface ToolActionRow {
  id: string;
  conversation_id: string;
  message_id: string | null;
  tool_name: string;
  args_json: string;
  result_json: string;
  created_at: string;
}

interface LeadRow {
  id: string;
  customer_id: string;
  product_id: string;
  amount_paise: number;
  monthly_income_paise: number;
  employment: string;
  conversation_id: string;
  created_at: string;
}

interface CaseRow {
  id: string;
  customer_id: string;
  conversation_id: string;
  kind: string;
  details: string;
  status: 'open' | 'closed';
  created_at: string;
}

interface GuidanceRow {
  id: string;
  text: string;
  cited_json: string;
  status: 'proposed' | 'approved' | 'rejected';
  version: number | null;
  reviewer: string | null;
  created_at: string;
  resolved_at: string | null;
}

function customerFromRow(row: CustomerRow): Customer {
  return {
    id: row.id,
    name: row.name,
    phone: row.phone,
    language: row.language,
    yearOfBirth: row.year_of_birth,
    marketingConsent: row.marketing_consent === 1,
    optedOut: row.opted_out === 1,
    isLead: row.is_lead === 1,
    avoidFromHour: row.avoid_from_hour,
    avoidToHour: row.avoid_to_hour,
    allowOutsideHours: row.allow_outside_hours === 1,
    pausedUntil: row.paused_until,
    pauseReason: row.pause_reason,
    contactStopped: row.contact_stopped === 1,
    numberBlocked: row.number_blocked === 1,
  };
}

function conversationFromRow(row: ConversationRow): Conversation {
  return {
    id: row.id,
    customerId: row.customer_id,
    loanId: row.loan_id,
    campaign: row.campaign,
    language: row.language,
    verified: row.verified === 1,
    failedVerifications: row.failed_verifications,
    verificationLocked: row.verification_locked === 1,
    guidanceVersion: row.guidance_version,
    status: row.status,
    endedReason: row.ended_reason,
    sessionNumber: row.session_number,
    startedAt: row.started_at,
  };
}

function promiseFromRow(row: PromiseRow): PromiseRecord {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    loanId: row.loan_id,
    amountPaise: row.amount_paise,
    payBy: row.pay_by,
    method: row.method,
    status: row.status,
    createdAt: row.created_at,
  };
}

function paymentFromRow(row: PaymentRow): PaymentRecord {
  return {
    id: row.id,
    loanId: row.loan_id,
    amountPaise: row.amount_paise,
    reference: row.reference,
    paidAt: row.paid_at,
    source: row.source,
  };
}

function contactFromRow(row: ContactRow): ContactRecord {
  return {
    id: row.id,
    customerId: row.customer_id,
    conversationId: row.conversation_id,
    campaign: row.campaign,
    createdAt: row.created_at,
    content: row.content,
    allowed: row.allowed === 1,
    reason: row.reason,
  };
}

function messageFromRow(row: MessageRow): StoredMessage {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    direction: row.direction,
    text: row.text,
    createdAt: row.created_at,
    replyTo: row.reply_to,
    afterVerification: row.after_verification === 1,
  };
}

function toolActionFromRow(row: ToolActionRow): ToolActionRecord {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    messageId: row.message_id,
    toolName: row.tool_name,
    argsJson: row.args_json,
    resultJson: row.result_json,
    createdAt: row.created_at,
  };
}

function productFromRow(row: ProductRow): Product {
  return {
    id: row.id,
    name: row.name,
    minAmountPaise: row.min_amount_paise,
    maxAmountPaise: row.max_amount_paise,
    annualRateBps: row.annual_rate_bps,
    tenureMonths: row.tenure_months,
    processingFeePaise: row.processing_fee_paise,
  };
}

function leadFromRow(row: LeadRow): LeadRecord {
  return {
    id: row.id,
    customerId: row.customer_id,
    productId: row.product_id,
    amountPaise: row.amount_paise,
    monthlyIncomePaise: row.monthly_income_paise,
    employment: row.employment,
    conversationId: row.conversation_id,
    createdAt: row.created_at,
  };
}

function caseFromRow(row: CaseRow): CaseRecord {
  return {
    id: row.id,
    customerId: row.customer_id,
    conversationId: row.conversation_id,
    kind: row.kind,
    details: row.details,
    status: row.status,
    createdAt: row.created_at,
  };
}

function guidanceFromRow(row: GuidanceRow): GuidanceNote {
  return {
    id: row.id,
    text: row.text,
    citedConversationIds: JSON.parse(row.cited_json) as string[],
    status: row.status,
    version: row.version,
    reviewer: row.reviewer,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  };
}

/** Short enough for a customer to read out. */
function customerReference(): string {
  return `SF-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
}
