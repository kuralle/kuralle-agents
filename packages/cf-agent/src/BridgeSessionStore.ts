import type { RunStore, Session, SessionStore, SessionDurableRuns } from '@kuralle-agents/core';
import { DURABLE_RUNS_KEY } from '@kuralle-agents/core';
import { getToolName, isToolUIPart, type TextPart, type ToolCallPart, type UIMessage } from 'ai';
import type { OrchestrationState, SqlExecutor } from './types.js';
import { OrchestrationStore } from './OrchestrationStore.js';

/** The durable run journal used to live on the Session under DURABLE_RUNS_KEY and
 *  was persisted in the orchestration blob. New runs go to SqlRunStore; get() still
 *  hydrates a legacy blob so pre-existing sessions can be copied forward once. */
type SessionWithRuns = Session & { [DURABLE_RUNS_KEY]?: SessionDurableRuns };

/**
 * Bridge SessionStore that splits concerns between CF and Kuralle.
 *
 * CF owns messages (via AIChatAgent's cf_ai_chat_agent_messages table).
 * Kuralle owns orchestration state (via OrchestrationStore).
 *
 * On get(): reconstructs a Session by combining CF's messages with
 * Kuralle's orchestration state.
 *
 * On save(): extracts orchestration state from the Session and saves
 * it. Does NOT save messages -- CF handles that via persistMessages().
 */
export class BridgeSessionStore implements SessionStore {
  private orchestration: OrchestrationStore;
  private cfMessages?: UIMessage[];
  private journal?: RunStore;
  private sessionId: string;
  private defaultAgentId: string;

  constructor(options: {
    sqlExecutor: SqlExecutor;
    sessionId: string;
    defaultAgentId: string;
  } & ({ cfMessages: UIMessage[] } | { journal: RunStore })) {
    this.orchestration = new OrchestrationStore(options.sqlExecutor);
    if ('cfMessages' in options) this.cfMessages = options.cfMessages;
    else this.journal = options.journal;
    this.sessionId = options.sessionId;
    this.defaultAgentId = options.defaultAgentId;
  }

  /** Refresh the live AIChatAgent message reference on a warm DO instance without reconstructing stores. */
  updateCfMessages(messages: UIMessage[]): void {
    this.cfMessages = messages;
  }

  /**
   * Reconstruct a Session from CF messages + orchestration state.
   * Keyed by `id`: multiple sessions (calls) per DO get isolated rows.
   */
  async get(id: string): Promise<Session | null> {
    const key = id || this.sessionId;
    const run = await this.journal?.getRunState(key);
    return this.snapshot(key, await this.orchestration.get(key), run?.messages);
  }

  private snapshot(key: string, orchState: OrchestrationState | null, history: Session['messages'] = []): Session {

    // Convert CF UIMessages to Kuralle ModelMessages
    const messages = this.cfMessages ? convertUIMessagesToModelMessages(this.cfMessages) : history;

    const session: SessionWithRuns = {
      id: key,
      conversationId: key,
      channelId: 'web',
      createdAt: new Date(),
      updatedAt: new Date(),
      messages,
      currentAgent: orchState?.currentAgent ?? this.defaultAgentId,
      workingMemory: orchState?.workingMemory ?? {},
      agentStates: (orchState?.agentStates ?? {}) as Session['agentStates'],
      handoffHistory: (orchState?.handoffHistory ?? []).map(h => ({
        ...h,
        timestamp: new Date(h.timestamp),
      })),
      state: orchState?.state,
      metadata: reviveMetadata(orchState?.metadata),
    };
    // Restore a pre-SqlRunStore journal so copy-forward can import it. New runs
    // are not written back here — see BridgeSessionStore.save.
    session[DURABLE_RUNS_KEY] = orchState?.durableRuns ?? {};
    session.version = orchState?.version ?? 0;
    return session;
  }

  /**
   * Save only orchestration state. CF handles message persistence.
   */
  async save(session: Session): Promise<Session> {
    const state: OrchestrationState = {
      currentAgent: session.currentAgent,
      workingMemory: session.workingMemory,
      agentStates: session.agentStates as Record<string, unknown>,
      handoffHistory: (session.handoffHistory ?? []).map(h => ({
        from: h.from,
        to: h.to,
        reason: h.reason,
        timestamp: h.timestamp instanceof Date
          ? h.timestamp.toISOString()
          : String(h.timestamp),
      })),
      state: session.state,
      metadata: session.metadata,
      version: session.version ?? 0,
    };
    return this.snapshot(session.id, await this.orchestration.save(session.id, state), session.messages);
  }

  async delete(id: string): Promise<void> {
    await this.orchestration.clear(id || this.sessionId);
  }

  async list(): Promise<Session[]> {
    // BridgeSessionStore is scoped to one DO; list() returns the current
    // session's reconstruction rather than all rows in the table.
    const session = await this.get(this.sessionId);
    return session ? [session] : [];
  }

  /** Garbage-collect orchestration rows older than `maxAgeMs`. */
  async cleanup(maxAgeMs: number): Promise<number> {
    return this.orchestration.cleanup(maxAgeMs);
  }
}

function reviveMetadata(metadata: OrchestrationState['metadata']): Session['metadata'] {
  if (!metadata) return undefined;
  return {
    ...metadata,
    createdAt: new Date(metadata.createdAt),
    lastActiveAt: new Date(metadata.lastActiveAt),
    handoffHistory: (metadata.handoffHistory ?? []).map(record => ({
      ...record,
      timestamp: new Date(record.timestamp),
    })),
  };
}

/**
 * Convert CF UIMessages (parts-based) to Kuralle ModelMessages (content-based).
 *
 * UIMessage has: { id, role, parts: [{type:'text', text:'...'}, {type:'tool-...'}] }
 * ModelMessage has: { role, content: string | [{type:'text', text:'...'}] }
 */
type AssistantContentPart = TextPart | ToolCallPart;

function convertUIMessagesToModelMessages(messages: UIMessage[]): Session['messages'] {
  const result: Session['messages'] = [];

  for (const msg of messages) {
    if (msg.role === 'user') {
      const text = msg.parts
        ?.filter((part): part is { type: 'text'; text: string } => part.type === 'text')
        .map((part) => part.text)
        .join('') ?? '';

      if (text) {
        result.push({ role: 'user', content: text });
      }
    } else if (msg.role === 'assistant') {
      const content: AssistantContentPart[] = [];

      for (const part of msg.parts ?? []) {
        if (part.type === 'text') {
          content.push({ type: 'text', text: part.text });
        } else if (isToolUIPart(part)) {
          content.push({
            type: 'tool-call',
            toolCallId: part.toolCallId,
            toolName: getToolName(part),
            input: 'input' in part ? part.input : undefined,
          });
        }
      }

      if (content.length > 0) {
        result.push({ role: 'assistant', content });
      }
    }
  }

  return result;
}
