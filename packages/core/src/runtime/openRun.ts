import { UncertainEffectError } from '../tools/effect/errors.js';
import { admitInput, type InputBlock } from './policies/agentTurn.js';
import type { ModelMessage, TelemetryOptions, TranscriptionModel } from 'ai';
import { transcribeAudioParts, type UserInputContent } from './userInput.js';
import type { Session } from '../types/session.js';
import type { SessionStore } from '../session/SessionStore.js';
import type { AgentConfig } from '../types/agentConfig.js';
import type { RunState, SignalDelivery } from './durable/types.js';
import { SessionRunStore } from './durable/SessionRunStore.js';
import { RunNotFoundError, type RunStore } from './durable/RunStore.js';
import type { ResolvedSelection } from '../types/selection.js';
import { resetTurnCount } from './policies/limits.js';
import { addSystemNote } from './systemNotes.js';
import { rejectSystemRoleInCallerMessages } from './stripSystemRoleMessages.js';
import { mutateSessionWithRetry } from '../session/utils.js';
import { stripInternalKeys } from './internalRunState.js';
import { DEFAULT_RUN_LEASE_TTL_MS, takeRunLease } from './durable/runLease.js';

export interface OpenRunOptions {
  sessionId: string;
  userId?: string;
  input?: UserInputContent;
  selection?: ResolvedSelection;
  /** Agent-initiated turn: no user input; a wake note is appended instead. */
  wake?: { reason: string; payload?: Record<string, unknown> };
  agentId?: string;
  seedMessages?: ModelMessage[];
  historyDelta?: ModelMessage[];
  callerInstructions?: string;
  signalDelivery?: SignalDelivery;
  idempotencyKey?: string;
  transcriptionModel?: TranscriptionModel;
  telemetry?: TelemetryOptions;
  defaultAgentId: string;
  sessionStore: SessionStore;
  runId?: string;
  runStore?: RunStore;
  leaseHolder?: string;
  leaseTtlMs?: number;
  abortSignal?: AbortSignal;
}

export function resolveRunStore(
  sessionStore: SessionStore,
  sessionId: string,
  override?: RunStore,
): RunStore {
  return override ?? new SessionRunStore(sessionStore, sessionId);
}

export interface OpenRunResult {
  session: Session;
  runState: RunState;
  runStore: RunStore;
  agent: AgentConfig;
  hasInput: boolean;
  newRun?: boolean;
  duplicate?: boolean;
  blocked?: InputBlock;
  acceptedInput?: UserInputContent;
}

export function mintRunId(uuid: () => string = () => globalThis.crypto.randomUUID()): string {
  return uuid();
}

type AgentLookup = Pick<ReadonlyMap<string, AgentConfig>, 'get'>;

export async function openRun(
  agentsById: AgentLookup,
  options: OpenRunOptions,
): Promise<OpenRunResult> {
  if (options.seedMessages?.length) {
    rejectSystemRoleInCallerMessages(options.seedMessages, 'seedMessages');
  }
  if (options.historyDelta?.length) {
    rejectSystemRoleInCallerMessages(options.historyDelta, 'historyDelta');
  }

  const session = await loadOrCreateSession(options);
  const runStore = resolveRunStore(options.sessionStore, session.id, options.runStore);
  const addressedRunId = options.signalDelivery?.runId ?? options.runId;

  let runId: string;
  let runState: RunState | null;

  if (addressedRunId !== undefined) {
    runState = await runStore.getRunState(addressedRunId);
    if (!runState || runState.sessionId !== session.id) {
      throw new RunNotFoundError(addressedRunId);
    }
    runId = addressedRunId;
  } else {
    runId = session.id;
    runState = await runStore.getRunState(runId);
  }

  const mintedThisCall = !runState;
  if (!runState) {
    const now = Date.now();
    runState = {
      runId,
      sessionId: session.id,
      status: 'running',
      activeAgentId: options.agentId ?? options.defaultAgentId,
      state: {},
      messages: [...(options.seedMessages ?? [])],
      createdAt: now,
      updatedAt: now,
    };
  }
  const agent = agentsById.get(runState.activeAgentId);
  if (!agent) throw new Error(`Unknown activeAgentId "${runState.activeAgentId}"`);

  if (options.idempotencyKey && runState.processedInboundKeys?.includes(options.idempotencyKey)) {
    return { session, runState, runStore, agent, hasInput: false, duplicate: true };
  }

  if (options.historyDelta?.length) {
    runState.messages = [...runState.messages, ...options.historyDelta];
  }

  if (options.callerInstructions?.trim()) {
    addSystemNote(runState, options.callerInstructions, {
      lifetime: 'run',
      tag: 'caller-instructions',
    });
  }

  const rawInput = options.selection?.id ?? options.input;
  let effectiveInput =
    rawInput === undefined
      ? undefined
      : await transcribeAudioParts(rawInput, options.transcriptionModel, options.telemetry);
  const hasInput =
    typeof effectiveInput === 'string'
      ? effectiveInput.length > 0
      : Array.isArray(effectiveInput) && effectiveInput.length > 0;

  let blocked: InputBlock | undefined;
  if (hasInput && effectiveInput !== undefined) {
    const draft: ModelMessage[] = [...runState.messages, { role: 'user', content: effectiveInput }];
    blocked = await admitInput(agent, session, draft, options.abortSignal, options.telemetry);
    const accepted = draft.at(-1);
    effectiveInput = !blocked && accepted?.role === 'user' ? accepted.content : undefined;
  } else if (
    (options.historyDelta?.length || (mintedThisCall && options.seedMessages?.length)) &&
    runState.messages.at(-1)?.role === 'user'
  ) {
    blocked = await admitInput(agent, session, runState.messages, options.abortSignal, options.telemetry);
  }
  if (!blocked && options.selection?.formData) {
    runState.state = { ...runState.state, ...stripInternalKeys(options.selection.formData) };
  }

  const advanceEpoch = !blocked && (hasInput || !!options.wake) && !options.signalDelivery;
  if (advanceEpoch && (runState.leaseHolder || runState.status === 'error')) {
    const pending = (await runStore.getSteps(runId)).find(
      (step) => step.kind === 'tool' && step.status === 'running' && step.name !== '__reserve',
    );
    if (pending) throw new UncertainEffectError(pending.name, pending.key);
    runState.status = 'running';
  }
  if (advanceEpoch) {
    runState.runEpoch = (runState.runEpoch ?? 0) + 1;
    resetTurnCount(runState);
  }

  if (hasInput && effectiveInput !== undefined) {
    if (options.idempotencyKey) {
      const processed = runState.processedInboundKeys ?? [];
      runState.processedInboundKeys = [...processed, options.idempotencyKey];
    }
    runState.messages = [...runState.messages, { role: 'user', content: effectiveInput }];
  }

  if (options.wake && !hasInput) {
    const payloadNote = options.wake.payload
      ? ` Context: ${JSON.stringify(options.wake.payload)}.`
      : '';
    addSystemNote(
      runState,
      `[Scheduled wake: ${options.wake.reason}]${payloadNote} ` +
        'There is no new user message. Re-engage the user proactively per your instructions; ' +
        'if a task is in progress, follow up on it gently.',
      { lifetime: 'turn', tag: 'wake' },
    );
  }

  const now = Date.now();
  if (runState.status === 'idle' || runState.status === 'finished') runState.status = 'running';
  takeRunLease(
    runState,
    options.leaseHolder ?? globalThis.crypto.randomUUID(),
    options.leaseTtlMs ?? DEFAULT_RUN_LEASE_TTL_MS,
    now,
  );
  runState.updatedAt = now;
  const mirror = (latest: Session) => {
    latest.currentAgent = latest.activeAgentId = agent.id;
    latest.messages = [...runState.messages];
  };

  let openedSession = session;
  if (runStore instanceof SessionRunStore && !options.runStore) {
    openedSession = await runStore.openTurn(runState, mirror, advanceEpoch);
  } else {
    if (mintedThisCall && runStore.initRun) await runStore.initRun(runState);
    else await runStore.putRunState(runState);
    if (advanceEpoch && !mintedThisCall) {
      await runStore.pruneStepsBeforeEpoch?.(runId, runState.runEpoch!);
    }
    openedSession = await mutateSessionWithRetry(options.sessionStore, session.id, mirror);
  }
  return {
    session: openedSession,
    runState,
    runStore,
    agent,
    hasInput,
    newRun: mintedThisCall,
    blocked,
    acceptedInput: effectiveInput,
  };
}

async function loadOrCreateSession(options: OpenRunOptions): Promise<Session> {
  const existing = await options.sessionStore.get(options.sessionId);
  if (existing) return existing;

  const probeId = options.runId ?? options.signalDelivery?.runId;
  if (probeId) throw new RunNotFoundError(probeId);

  const now = new Date();
  const session: Session = {
    id: options.sessionId,
    conversationId: options.sessionId,
    channelId: 'api',
    userId: options.userId,
    createdAt: now,
    updatedAt: now,
    messages: [],
    workingMemory: {},
    currentAgent: options.defaultAgentId,
    activeAgentId: options.defaultAgentId,
    agentStates: {},
    handoffHistory: [],
  };

  await options.sessionStore.save(session);
  return session;
}

export function newSessionId(): string {
  return globalThis.crypto.randomUUID();
}
