import type { ModelMessage, UserContent } from 'ai';

export type StepKind = 'tool' | 'approval' | 'signal' | 'now' | 'uuid';

export type StepStatus = 'running' | 'paused' | 'finished' | 'error' | 'aborted';

export interface StepRecord {
  index: number;
  key: string;
  kind: StepKind;
  name: string;
  signalId?: string;
  result?: unknown;
  error?: { name: string; message: string };
  /** Intent lifecycle: `running` = pending execute; `finished`/`error` = finalized. Legacy steps omit status. */
  status?: StepStatus;
  startedAt: number;
  finishedAt?: number;
  /** Logical-run epoch when this step was recorded. Absent on legacy steps → prune keeps them until superseded. */
  epoch?: number;
  interruptDecision?: InterruptDecisionRecord;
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
  flow?: string;
  node?: string;
}

export interface InterruptRequest {
  requestId: string;
  kind: 'approval' | 'signal';
  signalName: string;
  callsite: string;
  /** Durable step key consumed when the suspended call resumes. */
  resumeKey: string;
  createdAt: number;
  deadline: number | null;
  meta?: Record<string, unknown>;
  display: { title: string; description?: string };
  allowedDecisions: Array<'approve' | 'deny'>;
  responseSchema: Record<string, unknown>;
  operation?: FrozenToolOperation;
  continuation?: ModelMessage[];
}

export interface InterruptDecisionRecord {
  requestId: string;
  signalId: string;
  actor: SignalActor;
  decision?: 'approve' | 'deny';
  reason?: string;
  decidedAt: number;
}

export type RunKind = 'conversation';

export interface RunState {
  runId: string;
  sessionId: string;
  kind?: RunKind;
  status: 'running' | 'idle' | 'paused' | 'finished' | 'error' | 'aborted';
  activeAgentId: string;
  state: Record<string, unknown>;
  waitingFor?: InterruptRequest;
  messages: ModelMessage[];
  createdAt: number;
  updatedAt: number;
  runEpoch?: number;
  effectKeyVersion?: number;
  processedInboundKeys?: string[];
  lastDelivery?: { key: string; requestHash: string; text: string };
  pendingInput?: UserContent[];
  lastExtractedMessageCount?: number;
  leaseHolder?: string;
  leaseExpiresAt?: number;
}

export interface SignalDelivery {
  signalId: string;
  requestId: string;
  name: string;
  actor: SignalActor;
  decision?: 'approve' | 'deny';
  reason?: string;
  payload?: unknown;
  /**
   * Resume this run. Must already exist under the session named on the request.
   * Unknown and cross-session values fail closed. Omit to scan the session for a
   * matching `waitingFor` (legacy clients that only send sessionId).
   */
  runId?: string;
}

export interface PersistedRun {
  runState: RunState;
  steps: StepRecord[];
}

export const DURABLE_RUNS_KEY = 'durableRuns' as const;

export type SessionDurableRuns = Record<string, PersistedRun>;

export function runKind(run: { kind?: RunKind }): RunKind {
  return run.kind ?? 'conversation';
}

export type RunStatus = RunState['status'];

export interface RunFilter {
  status?: RunStatus;
  kind?: RunKind;
  waitingSignalId?: string;
  deadlineBefore?: Date;
}

export interface RunRef {
  runId: string;
  sessionId?: string;
  status: RunStatus;
  kind: RunKind;
  waitingFor?: InterruptRequest;
  updatedAt: number;
  leaseExpiresAt?: number;
}

export function runMatchesFilter(state: RunState, filter: RunFilter): boolean {
  if (filter.status !== undefined && state.status !== filter.status) return false;
  if (filter.kind !== undefined && runKind(state) !== filter.kind) return false;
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
    kind: runKind(state),
    updatedAt: state.updatedAt,
  };
  if (state.waitingFor !== undefined) ref.waitingFor = state.waitingFor;
  if (state.leaseExpiresAt !== undefined) ref.leaseExpiresAt = state.leaseExpiresAt;
  return ref;
}

export function readSessionDurableRuns(session: object): SessionDurableRuns {
  return (session as { [DURABLE_RUNS_KEY]?: SessionDurableRuns })[DURABLE_RUNS_KEY] ?? {};
}
