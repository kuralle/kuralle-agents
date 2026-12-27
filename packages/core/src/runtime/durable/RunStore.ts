import type { StepRecord, RunState, RunFilter, RunRef } from './types.js';

export class LogConflictError extends Error {
  readonly runId: string;
  readonly expectedIndex: number;
  readonly actualIndex: number;

  constructor(runId: string, expectedIndex: number, actualIndex: number) {
    super(
      `Log conflict for run ${runId}: expected append at index ${expectedIndex}, current length is ${actualIndex}. For parallel durable effects, use ctx.tool directly or reserve callsites with ctx.reserveCallsites(count) before supplying explicit indices.`,
    );
    this.name = 'LogConflictError';
    this.runId = runId;
    this.expectedIndex = expectedIndex;
    this.actualIndex = actualIndex;
  }
}

export class SuspendError extends Error {
  readonly waitingFor: string;

  constructor(waitingFor: string) {
    super(`Run suspended waiting for ${waitingFor}`);
    this.name = 'SuspendError';
    this.waitingFor = waitingFor;
  }
}

export class RunNotFoundError extends Error {
  constructor(runId: string) {
    super(`Run not found: ${runId}`);
    this.name = 'RunNotFoundError';
  }
}

/** Another process took this run over, so the turn that lost it must stop without writing. */
export class RunLeaseLostError extends Error {
  readonly runId: string;

  constructor(runId: string) {
    super(`This turn no longer holds run ${runId}. It stops, and its reply is dropped.`);
    this.name = 'RunLeaseLostError';
    this.runId = runId;
  }
}

export class StepNotFoundError extends Error {
  constructor(runId: string, key: string) {
    super(`Step not found for run ${runId}: ${key}`);
    this.name = 'StepNotFoundError';
  }
}

export class RunNotTerminalError extends Error {
  readonly runId: string;
  readonly status: RunState['status'];

  constructor(runId: string, status: RunState['status']) {
    super(
      `Refusing to delete run ${runId} in non-terminal status '${status}'. Pass { force: true } to delete a live run.`,
    );
    this.name = 'RunNotTerminalError';
    this.runId = runId;
    this.status = status;
  }
}

export interface DeleteRunOptions {
  force?: boolean;
}

export function isTerminalRunStatus(status: RunState['status']): boolean {
  return status === 'finished' || status === 'error' || status === 'aborted';
}

/** Makes a write conditional on the run's saved `leaseHolder`, checked in the same atomic step. */
export interface RunWriteGuard {
  leaseHolder: string;
}

export interface StepFinalizePatch {
  /** `paused`: the tool waits for a decision inside it and runs again. `running`: it does so now. */
  status: 'finished' | 'error' | 'paused' | 'running';
  result?: unknown;
  error?: { name: string; message: string };
  finishedAt?: number;
}

export interface RunStore {
  /**
   * Set to `true` when `appendStep`, `finalizeStep` and `putRunState` honour their `guard`: they
   * write nothing and throw `RunLeaseLostError` when the run is gone or has another holder. Without
   * it, Kuralle reads the run before each of those writes, which leaves a short gap.
   * `runRunStoreContract` requires it.
   */
  readonly guardsWrites?: boolean;
  appendStep(runId: string, record: StepRecord, guard?: RunWriteGuard): Promise<void>;
  finalizeStep(
    runId: string,
    key: string,
    patch: StepFinalizePatch,
    guard?: RunWriteGuard,
  ): Promise<void>;
  getSteps(runId: string): Promise<StepRecord[]>;
  getRunState(runId: string): Promise<RunState | null>;
  /**
   * Saves the run and sets `state.version`. Throws `StaleWriteError` when the run was saved since
   * `state` was read, so that two processes cannot undo each other's work.
   */
  putRunState(state: RunState, guard?: RunWriteGuard): Promise<void>;
  /** Creates the run. Throws `StaleWriteError` when it exists, so two first messages do not mix. */
  initRun?(state: RunState): Promise<void>;
  pruneStepsBeforeEpoch?(runId: string, keepEpoch: number): Promise<void>;
  reserveSteps?(runId: string, count: number): Promise<number[]>;
  /**
   * Moves `leaseExpiresAt` in one atomic step while the run is `running` and `holder` has the
   * lease, and otherwise writes nothing and returns `false`. `version` stays as it is. Without it,
   * Kuralle renews with `getRunState` and `putRunState`.
   */
  renewLease?(runId: string, holder: string, leaseExpiresAt: number): Promise<boolean>;
  /**
   * Changes `leaseHolder` from `from` to `to` in one atomic step, or writes nothing and returns
   * `false` when `from` is not the holder. Every other field stays as it is. Without it, Kuralle
   * uses `getRunState` and `putRunState`.
   */
  transferLease?(runId: string, from: string, to: string): Promise<boolean>;
  listRuns(filter: RunFilter): AsyncIterable<RunRef>;
  deleteRun(runId: string, options?: DeleteRunOptions): Promise<void>;
}
