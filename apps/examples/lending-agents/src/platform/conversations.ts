import type { Runtime, RunOptions } from '@kuralle-agents/core';
import type { App, Customer } from './app.js';
import { describeCalendar, type Clock } from './clock.js';
import type { ConversationRecord } from './conversation-record.js';
import type { SessionLock } from './session-lock.js';

const TURN_TIMEOUT_MS = 60_000;

export interface Turn {
  /** `with_human` means a person owns the conversation. Text is then the agent's last line, or empty. */
  status: 'replied' | 'with_human';
  text: string;
  tools: string[];
}

export interface Conversations {
  reply(input: { customerId: string; key: string; text: string }): Promise<Turn>;
  /** Starts contact. The agent speaks first, from the brief in `reason`. */
  start(input: {
    customerId: string;
    key: string;
    reason: string;
    details: Record<string, unknown>;
  }): Promise<Turn>;
  /** Gives the conversation back to the agent after a person has dealt with it. */
  resume(input: { customerId: string; resolution: string }): Promise<void>;
  /** Finishes turns that a crashed process left behind. The reply waits for whoever retries the message. */
  recoverInterrupted(): Promise<void>;
}

export function createConversations(options: {
  runtime: Runtime;
  app: App;
  lock: SessionLock;
  record: ConversationRecord;
  now: Clock;
}): Conversations {
  const { runtime, app, lock, record, now } = options;

  type TurnInput = Pick<RunOptions, 'input' | 'wake' | 'idempotencyKey'>;

  /** Runs one turn and records its reply under the key of the message it answers. */
  async function answer(customerId: string, key: string, callerInstructions: string, input: TurnInput | 'continue') {
    const turn = {
      sessionId: customerId,
      userId: customerId,
      callerInstructions,
      abortSignal: AbortSignal.timeout(TURN_TIMEOUT_MS),
    };
    // Addressing the run without new input makes Kuralle continue from its saved steps.
    const said = await collect(runtime.run(input === 'continue' ? { ...turn, runId: customerId } : { ...turn, ...input }));
    if (!said.text) throw new Error('The agent finished a turn without a reply.');
    await record.add({ key: `out:${key}`, customerId, direction: 'outbound', ...said, at: now() });
  }

  /**
   * Finishes a turn that crashed or failed before it replied, so that each message gets its own reply.
   * The caller holds the lock, so no other process is still working on it.
   */
  async function finishInterrupted(customerId: string): Promise<void> {
    const current = await runtime.getRunStore().getRunState(customerId);
    if (!current?.pendingDelivery) return;
    const callerInstructions = situation(await app.loadCustomer(customerId), now(), current.wake ? 'agent' : 'customer');
    await answer(customerId, current.pendingDelivery.key, callerInstructions, 'continue');
  }

  const isWithHuman = async (customerId: string) => (await runtime.getRun(customerId, customerId))?.status === 'paused';

  async function run(customerId: string, key: string, input: TurnInput): Promise<Turn> {
    const callerInstructions = situation(await app.loadCustomer(customerId), now(), input.wake ? 'agent' : 'customer');
    // One conversation per customer. The web and worker processes share it, so a lock guards each turn.
    return lock.hold(customerId, async () => {
      await finishInterrupted(customerId);
      if (!(await record.replyTo(customerId, key))) {
        if (typeof input.input === 'string') {
          await record.add({ key: `in:${key}`, customerId, direction: 'inbound', text: input.input, tools: [], at: now() });
        }
        if (await isWithHuman(customerId)) return { status: 'with_human', text: '', tools: [] };
        await answer(customerId, key, callerInstructions, input);
      }
      const { text, tools } = (await record.replyTo(customerId, key))!;
      return { status: (await isWithHuman(customerId)) ? 'with_human' : 'replied', text, tools };
    });
  }

  return {
    reply: ({ customerId, key, text }) => run(customerId, key, { input: text, idempotencyKey: key }),
    start: ({ customerId, key, reason, details }) => run(customerId, key, { wake: { reason, payload: details }, idempotencyKey: key }),
    resume: ({ customerId, resolution }) =>
      lock.hold(customerId, () => runtime.resumeFromEscalation(customerId, { resolutionSummary: resolution })),
    async recoverInterrupted() {
      for await (const { sessionId, leaseExpiresAt } of runtime.getRunStore().listRuns({ status: 'running' })) {
        if (!sessionId || (leaseExpiresAt !== undefined && leaseExpiresAt > Date.now())) continue;
        await lock.hold(sessionId, () => finishInterrupted(sessionId));
      }
    },
  };
}

/** Facts that change from turn to turn. Kept out of the agent's instructions so the prompt cache stays valid. */
export function situation(customer: Customer, now: Date, speaker: 'customer' | 'agent'): string {
  return [
    `You are messaging the number registered to ${customer.firstName}.`,
    speaker === 'customer'
      ? 'Reply in the language and script of the message they just sent. Judge that from its words alone, not from their name or from earlier messages. An English message gets a reply entirely in English.'
      : `You write first. Use the language and script of their last message, or ${customer.preferredLanguage} if they have not written yet.`,
    describeCalendar(now, customer.contact.timeZone),
  ].join('\n');
}

async function collect(handle: ReturnType<Runtime['run']>): Promise<Pick<Turn, 'text' | 'tools'>> {
  const spoken = new Map<string, string>();
  const tools: string[] = [];
  for await (const part of handle.events) {
    if (part.type === 'text-delta') spoken.set(part.payload.id, (spoken.get(part.payload.id) ?? '') + part.payload.delta);
    if (part.type === 'text-cancel') spoken.delete(part.payload.id);
    if (part.type === 'tool-call') tools.push(part.payload.toolName);
  }
  const result = await handle;
  const text = [...spoken.values()].map((segment) => segment.trim()).filter(Boolean).join('\n\n');
  return { text: text || result.text, tools };
}
