import { UncertainEffectError } from '../tools/effect/errors.js';
import { valueHash } from './durable/idempotency.js';
import { admitInput, type InputBlock } from './policies/agentTurn.js';
import type { ModelMessage, TelemetryOptions, TranscriptionModel } from 'ai';
import { transcribeAudioParts, type UserInputContent } from './userInput.js';
import type { Session } from '../types/session.js';
import { StaleWriteError, type SessionStore } from '../session/SessionStore.js';
import type { AgentConfig } from '../types/agentConfig.js';
import type { RunState, SignalDelivery, StepRecord } from './durable/types.js';
import { SessionRunStore } from './durable/SessionRunStore.js';
import { RunNotFoundError, type RunStore } from './durable/RunStore.js';
import type { ResolvedSelection } from '../types/selection.js';
import type { WakeOptions } from '../scheduler/index.js';
import { resetTurnCount } from './policies/limits.js';
import { addSystemNote, removeSystemNote } from './systemNotes.js';
import { completeDelivery, openLastTurn, releaseTurn } from './lastTurn.js';
import { rejectSystemRoleInCallerMessages } from './stripSystemRoleMessages.js';
import { mutateSessionWithRetry } from '../session/utils.js';
import { stripInternalKeys } from './internalRunState.js';
import { incrementHarnessTurn } from '../harness/procedure.js';
import { recoverContinuation, reportWaitingTurn, unsettledMessages } from './durable/decisions.js';
import { DEFAULT_RUN_LEASE_TTL_MS, takeRunLease, transferRunLease } from './durable/runLease.js';

export interface OpenRunOptions {
  sessionId: string;
  userId?: string;
  input?: UserInputContent;
  selection?: ResolvedSelection;
  /** Agent-initiated turn: no user input; a wake note is appended instead. */
  wake?: WakeOptions;
  agentId?: string;
  seedMessages?: ModelMessage[];
  historyDelta?: ModelMessage[];
  callerInstructions?: string;
  signalDelivery?: SignalDelivery;
  idempotencyKey?: string;
  turnId?: string;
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
  /** This call continues a turn that an earlier call opened. */
  continuesTurn?: boolean;
  blocked?: InputBlock;
  acceptedInput?: UserInputContent;
}

export function mintRunId(uuid: () => string = () => globalThis.crypto.randomUUID()): string {
  return uuid();
}

/** Identifies what one `idempotencyKey` was used for, so reuse for another request is rejected. */
function deliveryHash(options: OpenRunOptions): string {
  return valueHash({
    user: options.userId,
    agent: options.agentId,
    selection: options.selection,
    input: options.input,
    wake: options.wake,
  });
}

/**
 * The delivery `key` still owes a reply for, or `undefined` when it was already answered.
 *
 * Runs saved before `pendingDelivery` existed recorded only the key. For those, the newest key is
 * unanswered when no receipt names it and the run stopped mid-turn or still ends with the user.
 * Wakes have recorded `pendingDelivery` from the start, so a wake without one is never unanswered.
 */
function findUnansweredDelivery(
  runState: RunState,
  key: string,
  requestHash: string,
  isWake: boolean,
): RunState['pendingDelivery'] {
  const { pendingDelivery, lastDelivery, processedInboundKeys, status, messages } = runState;
  if (pendingDelivery) return pendingDelivery.key === key ? pendingDelivery : undefined;
  if (isWake || lastDelivery?.key === key || processedInboundKeys?.at(-1) !== key) return undefined;
  const stoppedMidTurn = status === 'running' || status === 'error';
  return stoppedMidTurn || messages.at(-1)?.role === 'user' ? { key, requestHash } : undefined;
}

/** A tool call whose outcome is not known. */
export const unfinishedTool = (steps: StepRecord[]): StepRecord | undefined =>
  steps.find(({ kind, status, name }) => kind === 'tool' && status === 'running' && name !== '__reserve');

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

  const requestHash = options.idempotencyKey ? deliveryHash(options) : undefined;
  let resumedDelivery = false;
  if (
    options.idempotencyKey &&
    requestHash &&
    runState.processedInboundKeys?.includes(options.idempotencyKey)
  ) {
    const unanswered = findUnansweredDelivery(
      runState,
      options.idempotencyKey,
      requestHash,
      !!options.wake,
    );
    const recorded =
      unanswered ??
      (runState.lastDelivery?.key === options.idempotencyKey ? runState.lastDelivery : undefined);
    if (recorded && recorded.requestHash !== requestHash) {
      throw new Error('Input ID already used for another request');
    }
    if (!unanswered) {
      return { session, runState, runStore, agent, hasInput: false, duplicate: true };
    }
    runState.pendingDelivery = unanswered;
    const reply = runState.messages.at(-1);
    const { messageCount } = unanswered;
    const repliedSinceOpen = messageCount === undefined || runState.messages.length > messageCount;
    if (
      runState.leaseHolder &&
      repliedSinceOpen &&
      reply?.role === 'assistant' &&
      typeof reply.content === 'string'
    ) {
      // The earlier attempt saved its reply but never closed the turn: it still holds the lease.
      // Close it now, because running the model again would answer the same request twice.
      completeDelivery(runState, reply.content);
      releaseTurn(runState);
      await runStore.putRunState(runState);
      return { session, runState, runStore, agent, hasInput: false, duplicate: true };
    }
    resumedDelivery = true;
  }

  const holder = options.leaseHolder ?? globalThis.crypto.randomUUID();
  let journal: StepRecord[] | undefined;
  if (!mintedThisCall && runState.leaseHolder && runState.leaseHolder !== holder) {
    // Another process had this run and may still be alive. Take the run before reading what that
    // process did: afterwards it cannot start another tool. A turn that must stop at a tool still
    // running takes nothing, so the other process can finish it and reply.
    const startsTurn =
      !resumedDelivery &&
      !options.signalDelivery &&
      !!(options.input || options.selection || options.historyDelta?.length || options.wake);
    journal = await runStore.getSteps(runId);
    if (!startsTurn || !unfinishedTool(journal)) {
      // When this returns false the run changed meanwhile, so it is read again either way.
      await transferRunLease(runStore, runId, runState.leaseHolder, holder);
      return openRun(agentsById, { ...options, leaseHolder: holder });
    }
  }
  const guard = runState.leaseHolder === holder ? { leaseHolder: holder } : undefined;

  /** This call continues a user message, which is already in the transcript. A wake adds none. */
  const resumedInput = resumedDelivery && !options.wake;

  const userSentHistory = !resumedDelivery && options.historyDelta?.at(-1)?.role === 'user';
  const openedLength = runState.messages.length;
  if (!resumedDelivery && options.historyDelta?.length) {
    runState.messages = [...runState.messages, ...options.historyDelta];
  }

  if (options.callerInstructions?.trim()) {
    addSystemNote(runState, options.callerInstructions, {
      lifetime: 'run',
      tag: 'caller-instructions',
    });
  }

  // A continued delivery already has its message in the transcript.
  const rawInput = resumedDelivery ? undefined : (options.selection?.id ?? options.input);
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
    (resumedInput ||
      options.historyDelta?.length || (mintedThisCall && options.seedMessages?.length)) &&
    runState.messages.at(-1)?.role === 'user'
  ) {
    blocked = await admitInput(agent, session, runState.messages, options.abortSignal, options.telemetry);
  }
  if (!blocked && !resumedDelivery && options.selection?.formData) {
    runState.state = { ...runState.state, ...stripInternalKeys(options.selection.formData) };
  }

  const advanceEpoch =
    !blocked &&
    !resumedDelivery &&
    (hasInput || userSentHistory || !!options.wake) &&
    !options.signalDelivery;
  if (runState.waitingFor && !runState.waitingFor.continuation) {
    recoverContinuation(runState, await runStore.getSteps(runId));
  }
  const stopped = !!runState.leaseHolder || runState.status === 'error';
  if (advanceEpoch && !mintedThisCall) {
    // Only the journal knows what the last turn did. The run may have been saved before a tool
    // started, and a blocked message closes it without looking.
    const steps = journal ?? (await runStore.getSteps(runId));
    const pending = unfinishedTool(steps);
    if (pending) throw new UncertainEffectError(pending.name, pending.key);
    if (stopped) runState.status = 'running';
    // The last turn may not have reached its reply. The model must know what that turn did.
    runState.messages = [
      ...runState.messages.slice(0, openedLength),
      ...unsettledMessages(runState, steps, agent.limits?.maxToolResultTokens),
      ...reportWaitingTurn(runState, steps, agent.limits?.maxToolResultTokens),
      ...runState.messages.slice(openedLength),
    ];
  }
  if (advanceEpoch) {
    runState.modelDecisions = { made: 0, settled: 0 };
    runState.runEpoch = (runState.runEpoch ?? 0) + 1;
    resetTurnCount(runState);
    // A new turn answers the whole transcript, so an older unanswered delivery ends here.
    delete runState.pendingDelivery;
  } else if (resumedDelivery) {
    // Same `runEpoch`: tool calls the earlier attempt finished replay from the effect log.
    if (runState.status === 'error') runState.status = 'running';
    resetTurnCount(runState);
  } else if (!stopped && !runState.waitingFor) {
    // The last turn closed, so its decisions are not missing even if no one counted them.
    runState.modelDecisions ??= { made: 0, settled: 0 };
  }

  const acceptsInput = hasInput && effectiveInput !== undefined;
  if (acceptsInput) {
    runState.messages = [...runState.messages, { role: 'user', content: effectiveInput! }];
  }
  const userSpoke = acceptsInput || (userSentHistory && !blocked);
  const continuesStoppedTurn = resumedDelivery || (!advanceEpoch && stopped);
  if (userSpoke || blocked || !continuesStoppedTurn || !runState.lastTurn) {
    openLastTurn(runState, options.turnId, userSpoke);
  } else {
    runState.lastTurn.id = options.turnId ?? runState.lastTurn.id;
  }
  if (options.idempotencyKey && requestHash && (acceptsInput || (options.wake && advanceEpoch))) {
    const processed = runState.processedInboundKeys ?? [];
    runState.processedInboundKeys = [...processed, options.idempotencyKey];
    runState.pendingDelivery = {
      key: options.idempotencyKey,
      requestHash,
      messageCount: runState.messages.length,
    };
  }

  // A confirmation needs a message from the user. Only this call can tell that one arrived: a wake, a
  // sweep and a handoff also run the agent, and none of them is an answer.
  if (userSpoke) incrementHarnessTurn(runState.state);

  const userWrote =
    hasInput || resumedInput || options.historyDelta?.at(-1)?.role === 'user';
  if (options.wake) {
    // Stores keep run state as JSON, so save the payload in the form a later process reads back.
    runState.wake = JSON.parse(JSON.stringify(options.wake)) as WakeOptions;
  } else if (userWrote) {
    delete runState.wake;
    removeSystemNote(runState, 'wake');
  }
  // Without new input, this call continues the turn that `runState.wake` started, if any.
  if (runState.wake && !hasInput) {
    const { reason, payload } = runState.wake;
    const payloadNote = payload ? ` Context: ${JSON.stringify(payload)}.` : '';
    addSystemNote(
      runState,
      `[Scheduled wake: ${reason}]${payloadNote} ` +
        'There is no new user message. Re-engage the user proactively per your instructions; ' +
        'if a task is in progress, follow up on it gently.',
      { lifetime: 'turn', tag: 'wake' },
    );
  }

  const now = Date.now();
  if (runState.status === 'idle' || runState.status === 'finished') runState.status = 'running';
  takeRunLease(
    runState,
    holder,
    options.leaseTtlMs ?? DEFAULT_RUN_LEASE_TTL_MS,
    now,
  );
  runState.updatedAt = now;
  const mirror = (latest: Session) => {
    latest.currentAgent = latest.activeAgentId = agent.id;
    latest.messages = [...runState.messages];
  };

  // While a call waits for approval, the journal holds its decision and what it already did.
  const prune = advanceEpoch && !runState.waitingFor;
  const inSession = runStore instanceof SessionRunStore && !options.runStore ? runStore : undefined;
  let openedSession = session;
  try {
    if (inSession) openedSession = await inSession.openTurn(runState, mirror, prune, guard);
    else if (mintedThisCall && runStore.initRun) await runStore.initRun(runState);
    else await runStore.putRunState(runState, guard);
  } catch (error) {
    if (!(error instanceof StaleWriteError)) throw error;
    // Another process opened a turn since the run was read, and nothing was written here.
    return openRun(agentsById, { ...options, leaseHolder: holder });
  }
  if (!inSession) {
    if (prune && !mintedThisCall) {
      await runStore.pruneStepsBeforeEpoch?.(runId, runState.runEpoch!);
    }
    openedSession = await mutateSessionWithRetry(options.sessionStore, session.id, mirror);
  }
  const accepted = resumedInput && !blocked ? runState.messages.at(-1) : undefined;
  return {
    session: openedSession,
    runState,
    runStore,
    agent,
    hasInput: hasInput || resumedInput,
    newRun: mintedThisCall,
    continuesTurn: resumedDelivery || (!advanceEpoch && !blocked),
    blocked,
    acceptedInput: accepted?.role === 'user' ? accepted.content : effectiveInput,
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
