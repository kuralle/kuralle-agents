import type { ModelMessage, UserContent } from 'ai';
import type { WakeOptions } from '../../scheduler/index.js';

export type StepKind = 'tool' | 'model' | 'approval' | 'signal' | 'now' | 'uuid';

export type StepStatus = 'running' | 'paused' | 'finished' | 'error' | 'aborted';

export interface StepRecord {
  index: number;
  key: string;
  kind: StepKind;
  name: string;
  signalId?: string;
  result?: unknown;
  error?: { name: string; message: string };
  status?: StepStatus;
  startedAt: number;
  finishedAt?: number;
  epoch?: number;
  interruptDecision?: InterruptDecisionRecord;
}

/** One tool call of a recorded model decision. */
export interface DecidedToolCall {
  toolCallId: string;
  toolName: string;
  input: unknown;
  /** Identifies this call in the run, so a replay finds the step it wrote. */
  callsite: string;
  /** Journal key of the call. Absent when the tool's own `idempotencyKey` rejected the arguments. */
  effectKey?: string;
}

/**
 * What the model answered when it asked for tools: the `result` of a `model` step. It is saved
 * before the first of those tools starts, so a turn that continues after a crash follows it instead
 * of asking the model again.
 */
export interface ModelDecision {
  messages: ModelMessage[];
  calls: DecidedToolCall[];
  /** Text the model wrote beside the calls. */
  text: string;
}

export interface SignalActor {
  id: string;
  type: 'user' | 'service' | 'system';
}

export interface FrozenToolOperation {
  toolCallId: string;
  toolName: string;
  args: unknown;
  argsHash: string;
  effectKey: string;
  callsite: string;
  stepIndex?: number;
  source: 'model' | 'action';
}

export interface InterruptRequest {
  requestId: string;
  kind: 'approval' | 'signal';
  signalName: string;
  callsite: string;
  resumeKey: string;
  createdAt: number;
  deadline: number | null;
  meta?: Record<string, unknown>;
  display: { title: string; description?: string };
  allowedDecisions: Array<'approve' | 'deny'>;
  responseSchema: Record<string, unknown>;
  operation?: FrozenToolOperation;
  continuation?: ModelMessage[];
  /** The approved call that asked for this decision while it ran. It runs again afterwards. */
  resumes?: InterruptRequest;
  /**
   * Set once the user wrote while the call waited. The transcript then has an answer for the call, so
   * its result is added later under this id. Events and audit entries keep the id of the operation.
   */
  transcriptCallId?: string;
}

export interface InterruptDecisionRecord {
  requestId: string;
  signalId: string;
  actor: SignalActor;
  decision?: 'approve' | 'deny';
  reason?: string;
  decidedAt: number;
}

export interface RunState {
  runId: string;
  sessionId: string;
  status: 'running' | 'idle' | 'paused' | 'finished' | 'error' | 'aborted';
  activeAgentId: string;
  state: Record<string, unknown>;
  waitingFor?: InterruptRequest;
  messages: ModelMessage[];
  createdAt: number;
  updatedAt: number;
  runEpoch?: number;
  processedInboundKeys?: string[];
  /** Receipt for the last completed delivery: a retry of `key` gets `text` back without a model call. */
  lastDelivery?: { key: string; requestHash: string; text: string };
  /**
   * The accepted `idempotencyKey` whose reply has not been produced yet. It is written with the
   * user message or the wake and becomes `lastDelivery` when the turn completes, so a retry after
   * a crash or a model error continues the turn instead of being mistaken for an answered duplicate.
   * `messageCount` is the length of `messages` when the turn opened, so an assistant message after
   * it is this delivery's reply and not an older one.
   */
  pendingDelivery?: { key: string; requestHash: string; messageCount?: number };
  /**
   * Where the newest turn starts in `messages`, and whether that message is the user's. `id` is the
   * `turnId` it ran with. A correction of the turn must not touch what came before it.
   */
  lastTurn?: { id?: string; start: number; hasInput: boolean };
  /**
   * The wake that started the current turn. It stays while the turn is paused or was interrupted,
   * so the call that continues it still knows no user wrote. Cleared when the turn completes or a
   * user message starts a new one.
   */
  wake?: WakeOptions;
  /**
   * Model decisions of the current turn: how many were `made`, and how many are `settled`, which
   * means `messages` accounts for them. A turn that continues replays the rest. Absent on a turn
   * opened by a version that did not record decisions.
   */
  modelDecisions?: { made: number; settled: number };
  pendingInput?: UserContent[];
  lastExtractedMessageCount?: number;
  leaseHolder?: string;
  leaseExpiresAt?: number;
  /** Set by the run store, which rejects a write that was made from an older read. */
  version?: number;
}

export interface SignalDelivery {
  signalId: string;
  requestId: string;
  name: string;
  actor: SignalActor;
  decision?: 'approve' | 'deny';
  reason?: string;
  payload?: unknown;
  runId?: string;
}

export interface PersistedRun {
  runState: RunState;
  steps: StepRecord[];
}

export const DURABLE_RUNS_KEY = 'durableRuns' as const;

export type SessionDurableRuns = Record<string, PersistedRun>;

export type RunStatus = RunState['status'];

export interface RunFilter {
  status?: RunStatus;
  waitingSignalId?: string;
  deadlineBefore?: Date;
}

export interface RunRef {
  runId: string;
  sessionId?: string;
  status: RunStatus;
  waitingFor?: InterruptRequest;
  updatedAt: number;
  leaseExpiresAt?: number;
}

export function runMatchesFilter(state: RunState, filter: RunFilter): boolean {
  if (filter.status !== undefined && state.status !== filter.status) return false;
  if (filter.waitingSignalId !== undefined) {
    if (state.waitingFor?.requestId !== filter.waitingSignalId) return false;
  }
  if (filter.deadlineBefore !== undefined) {
    const deadline = state.waitingFor?.deadline;
    if (deadline == null || deadline >= filter.deadlineBefore.getTime()) return false;
  }
  return true;
}

export function toRunRef(state: RunState, storedInSessionId?: string): RunRef {
  const ref: RunRef = {
    runId: state.runId,
    sessionId: storedInSessionId ?? state.sessionId,
    status: state.status,
    updatedAt: state.updatedAt,
  };
  if (state.waitingFor !== undefined) ref.waitingFor = state.waitingFor;
  if (state.leaseExpiresAt !== undefined) ref.leaseExpiresAt = state.leaseExpiresAt;
  return ref;
}

export function readSessionDurableRuns(session: object): SessionDurableRuns {
  return (session as { [DURABLE_RUNS_KEY]?: SessionDurableRuns })[DURABLE_RUNS_KEY] ?? {};
}
