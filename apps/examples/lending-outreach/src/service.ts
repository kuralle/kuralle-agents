import { createRuntime, type Runtime, type StreamPart } from '@kuralle-agents/core';
import type { LanguageModel, ModelMessage } from 'ai';
import { buildAgents } from './agents.js';
import { accountFacts } from './account.js';
import type { LendingBackend } from './backend.js';
import { addIstDays, decideContact, istDateString, selectOutreach } from './contact-policy.js';
import { scriptInstruction } from './script.js';
import { FRONT_DESK, agentIdFor, sessionIdFor } from './session.js';
import { openingTemplate } from './templates.js';
import {
  DEFAULT_CONTACT_POLICY,
  HttpError,
  type Campaign,
  type Clock,
  type ContactDecision,
  type ContactPolicy,
  type Conversation,
  type StoredMessage,
} from './types.js';

/** Front desk, then the account, then back again if someone else takes over the phone. */
const MAX_DESKS_PER_MESSAGE = 3;

export interface OutreachStartResult {
  customerId: string;
  campaign: Campaign;
  conversationId?: string;
  decision: ContactDecision;
}

interface ToolAction {
  name: string;
  args: unknown;
  result: unknown;
}

export class OutreachService {
  private readonly runtime: Runtime;
  private readonly backend: LendingBackend;
  private readonly clock: Clock;
  private readonly policy: ContactPolicy;
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(input: { backend: LendingBackend; model: LanguageModel; clock: Clock; policy?: ContactPolicy }) {
    this.backend = input.backend;
    this.clock = input.clock;
    this.policy = input.policy ?? DEFAULT_CONTACT_POLICY;
    this.runtime = createRuntime({
      agents: buildAgents(input.model, input.backend, input.clock, this.policy),
      defaultAgentId: FRONT_DESK,
    });
  }

  /** The only code that starts contact. No model is involved. Safe to call as often as you like. */
  async startDueOutreach(): Promise<OutreachStartResult[]> {
    const now = this.clock();
    const today = istDateString(now, this.policy.timeZone);
    await this.backend.settlePromises(today);
    await this.backend.closeIdleConversations(
      new Date(now.getTime() - this.policy.idleHours * 3_600_000).toISOString(),
    );

    const guidanceVersion = await this.backend.currentGuidanceVersion();
    const contactsSince = new Date(
      `${addIstDays(now, -7, this.policy.timeZone)}T00:00:00+05:30`,
    ).toISOString();
    const results: OutreachStartResult[] = [];

    for (const customer of await this.backend.listCustomers()) {
      const due = selectOutreach({
        customer,
        loans: await this.backend.listLoans(customer.id),
        sales: await this.backend.salesHistory(customer.id),
        now,
        policy: this.policy,
      });
      if (!due) continue;
      const { campaign, loan } = due;

      let decision = decideContact({
        campaign,
        customer,
        loan,
        recentContacts: await this.backend.recentContacts(customer.id, contactsSince),
        now,
        policy: this.policy,
        hasOpenConversation: Boolean(await this.backend.findOpenConversation(customer.id)),
      });

      let conversationId: string | undefined;
      if (decision.allowed) {
        conversationId = crypto.randomUUID();
        try {
          await this.backend.startOutreach({
            conversationId,
            customerId: customer.id,
            loanId: loan?.id ?? null,
            campaign,
            language: customer.language,
            guidanceVersion,
            startedAt: now.toISOString(),
            template: openingTemplate(campaign, customer.language),
            contactId: `contact-${conversationId}`,
            messageId: `open-${conversationId}`,
          });
        } catch (error) {
          // Another run may have started one since we looked. Anything else is a real failure.
          if (!(await this.backend.findOpenConversation(customer.id))) throw error;
          conversationId = undefined;
          decision = { allowed: false, reason: 'active_conversation' };
        }
      }

      if (decision.reason) {
        await this.backend.recordBlockedAttempt({
          customerId: customer.id,
          campaign,
          day: today,
          createdAt: now.toISOString(),
          reason: decision.reason,
        });
      }
      results.push({ customerId: customer.id, campaign, decision, ...(conversationId ? { conversationId } : {}) });
    }
    return results;
  }

  /**
   * Answers one customer message. Safe to retry with the same messageId: an answered message
   * returns its stored reply, and one whose reply failed is picked up where it stopped.
   */
  async receiveMessage(input: {
    conversationId: string;
    text: string;
    messageId: string;
  }): Promise<{ reply: string; duplicate: boolean }> {
    const previous = this.queues.get(input.conversationId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(() => this.answer(input));
    this.queues.set(input.conversationId, current);
    try {
      return await current;
    } finally {
      if (this.queues.get(input.conversationId) === current) this.queues.delete(input.conversationId);
    }
  }

  private async answer(input: { conversationId: string; text: string; messageId: string }) {
    const { conversationId, messageId, text } = input;
    await this.loadConversation(conversationId);

    const stored = await this.backend.listMessages(conversationId);
    const position = stored.findIndex((message) => message.id === messageId);
    if (position >= 0) {
      if (stored[position]!.direction !== 'inbound' || stored[position]!.text !== text) {
        throw new HttpError(409, 'This messageId was already used for a different message.');
      }
      // If a later message was answered first, that reply took this one into account.
      const reply =
        stored.find((message) => message.replyTo === messageId) ??
        stored.slice(position).find((message) => message.direction === 'outbound');
      if (reply) return { reply: reply.text, duplicate: true };
    } else {
      await this.backend.receiveInbound({
        id: messageId,
        conversationId,
        text,
        createdAt: this.clock().toISOString(),
      });
    }

    const history = position >= 0 ? stored.slice(0, position) : stored;
    for (let desk = 0; desk < MAX_DESKS_PER_MESSAGE; desk += 1) {
      const conversation = await this.loadConversation(conversationId);
      const reply = await this.runDesk(conversation, history, { id: messageId, text });

      // Identity was confirmed or withdrawn during the turn, so a different agent must answer.
      const after = await this.loadConversation(conversationId);
      if (after.sessionNumber !== conversation.sessionNumber) continue;
      if (!reply) break;

      await this.backend.recordReply({
        id: `reply-${messageId}`,
        conversationId,
        replyTo: messageId,
        text: reply,
        createdAt: this.clock().toISOString(),
        afterVerification: conversation.verified,
      });
      return { reply, duplicate: false };
    }
    throw new HttpError(502, 'No reply was produced. Send the same messageId again.');
  }

  private async runDesk(
    conversation: Conversation,
    history: StoredMessage[],
    message: { id: string; text: string },
  ): Promise<string> {
    const sessionId = sessionIdFor(conversation);
    const run = await this.runtime.getRunStore(sessionId).getRunState(sessionId).catch(() => null);
    const alreadyAccepted = run?.processedInboundKeys?.includes(message.id) ?? false;

    // Guidance is learned from account conversations, so the front desk never sees it.
    const agentId = agentIdFor(conversation);
    const guidance =
      agentId === FRONT_DESK ? '' : await this.backend.guidanceTextForVersion(conversation.guidanceVersion);

    const customerMessages = history.filter((item) => item.direction === 'inbound').map((item) => item.text);
    const account =
      conversation.verified && conversation.loanId
        ? await accountFacts(this.backend, conversation.loanId, istDateString(this.clock(), this.policy.timeZone))
        : '';
    const callerInstructions = [
      account,
      guidance && `Reviewed advice from earlier conversations:\n${guidance}`,
      scriptInstruction([...customerMessages, message.text]),
    ].filter(Boolean).join('\n\n');

    const handle = this.runtime.run(
      alreadyAccepted
        ? { sessionId, runId: sessionId, callerInstructions } // Re-enter a failed turn. Finished tool calls are not repeated.
        : {
            sessionId,
            agentId,
            input: message.text,
            idempotencyKey: message.id,
            seedMessages: seedFor(conversation, history),
            callerInstructions,
          },
    );

    const events = readTurn(handle.events);
    try {
      await handle;
    } finally {
      for (const action of (await events).actions) {
        await this.backend.insertToolAction({
          conversationId: conversation.id,
          messageId: message.id,
          toolName: action.name,
          args: action.args,
          result: action.result,
          createdAt: this.clock().toISOString(),
        });
      }
    }
    return (await events).reply;
  }

  private async loadConversation(id: string): Promise<Conversation> {
    const conversation = await this.backend.getConversation(id);
    if (!conversation) throw new HttpError(404, 'Conversation not found.');
    return conversation;
  }
}

/** The transcript a new session starts from. An unconfirmed reader never gets the confirmed part. */
function seedFor(conversation: Conversation, history: StoredMessage[]): ModelMessage[] {
  const hideAccount = agentIdFor(conversation) === FRONT_DESK;
  return history
    .filter((message) => !(hideAccount && message.afterVerification))
    .map((message) => ({
      role: message.direction === 'inbound' ? ('user' as const) : ('assistant' as const),
      content: message.text,
    }));
}

/**
 * Collects tool actions and the reply. Text written before and after a tool call arrives as
 * separate model calls, so each becomes its own paragraph.
 */
async function readTurn(events: AsyncIterable<StreamPart>): Promise<{ reply: string; actions: ToolAction[] }> {
  const args = new Map<string, unknown>();
  const actions: ToolAction[] = [];
  const paragraphs: string[] = [''];
  try {
    for await (const part of events) {
      if (part.type === 'model-call-start') paragraphs.push('');
      if (part.type === 'text-delta') paragraphs[paragraphs.length - 1] += part.payload.delta;
      if (part.type === 'tool-call') args.set(part.payload.toolCallId ?? part.payload.toolName, part.payload.args);
      if (part.type === 'tool-result' && !part.payload.preliminary) {
        const { toolName, toolCallId, result } = part.payload;
        actions.push({ name: toolName, args: args.get(toolCallId ?? toolName), result });
      }
    }
  } catch {
    // The turn failed. Awaiting the handle reports why; the actions so far still belong in the record.
  }
  const reply = paragraphs.map((text) => text.trim()).filter(Boolean).join('\n\n');
  return { reply, actions };
}
