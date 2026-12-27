import type { Session } from '../../types/session.js';
import { commitSessionMutation, mutateSessionWithRetry } from '../../session/utils.js';
import { StaleWriteError, type SessionStore } from '../../session/SessionStore.js';
import type { RunState, StepRecord, PersistedRun, SessionDurableRuns, RunFilter, RunRef } from './types.js';
import { assertRunLease, holdsRunLease } from './runLease.js';
import { DURABLE_RUNS_KEY, readSessionDurableRuns, runMatchesFilter, toRunRef } from './types.js';
import {
  LogConflictError,
  RunNotFoundError,
  RunNotTerminalError,
  StepNotFoundError,
  isTerminalRunStatus,
  type DeleteRunOptions,
  type RunStore,
  type RunWriteGuard,
  type StepFinalizePatch,
} from './RunStore.js';

function cloneSession<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

function readRuns(session: Session): SessionDurableRuns {
  return readSessionDurableRuns(session);
}

function writeRuns(session: Session, runs: SessionDurableRuns): void {
  (session as Session & { [DURABLE_RUNS_KEY]?: SessionDurableRuns })[DURABLE_RUNS_KEY] = runs;
}

function getPersistedRun(session: Session, runId: string): PersistedRun | undefined {
  return readRuns(session)[runId];
}

/**
 * The copy of `state` to save, one version on. Two processes that read the same run cannot both
 * write it: the second one has an old version, and its write throws.
 */
function nextVersion(state: RunState, saved: RunState | undefined): RunState {
  const expected = state.version ?? 0;
  const actual = saved?.version ?? 0;
  if (expected !== actual) throw new StaleWriteError(state.runId, expected, actual);
  return cloneSession({ ...state, version: actual + 1 });
}

export class SessionRunStore implements RunStore {
  readonly guardsWrites = true;
  // Never serve reads from this snapshot. Only a successful CAS can validate it.
  private committed?: Session;
  private lastSave: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly sessionStore: SessionStore,
    private readonly sessionId: string,
  ) {}

  private async mutateSession(
    mutator: (session: Session) => void | Promise<void>,
    sessionId: string = this.sessionId,
  ): Promise<void> {
    const snapshot = this.committed?.id === sessionId ? this.committed : undefined;
    // A concurrent operation must not mutate the same object.
    this.committed = undefined;
    const saved = await commitSessionMutation(this.sessionStore, sessionId, mutator, snapshot);
    if (saved?.version !== undefined) this.committed = saved;
  }

  async appendStep(runId: string, record: StepRecord, guard?: RunWriteGuard): Promise<void> {
    await this.mutateSession((session) => {
      const runs = readRuns(session);
      const persisted = runs[runId];
      if (!persisted) {
        throw new RunNotFoundError(runId);
      }
      assertRunLease(runId, persisted.runState, guard);

      const existingAtIndex = persisted.steps[record.index];
      if (existingAtIndex?.name === '__reserve') {
        if (persisted.steps.some((step) => step.key === record.key && step.index !== record.index)) {
          throw new LogConflictError(runId, record.index, persisted.steps.length);
        }
        persisted.steps[record.index] = cloneSession(record);
      } else if (persisted.steps.length !== record.index) {
        throw new LogConflictError(runId, record.index, persisted.steps.length);
      } else if (persisted.steps.some((step) => step.key === record.key)) {
        throw new LogConflictError(runId, record.index, persisted.steps.length);
      } else {
        persisted.steps.push(cloneSession(record));
      }
      persisted.runState.updatedAt = Date.now();
      runs[runId] = persisted;
      writeRuns(session, runs);
    });
  }

  async finalizeStep(
    runId: string,
    key: string,
    patch: StepFinalizePatch,
    guard?: RunWriteGuard,
  ): Promise<void> {
    await this.mutateSession((session) => {
      const runs = readRuns(session);
      const persisted = runs[runId];
      if (!persisted) {
        throw new RunNotFoundError(runId);
      }
      assertRunLease(runId, persisted.runState, guard);

      const stepIndex = persisted.steps.findIndex((step) => step.key === key);
      if (stepIndex === -1) {
        throw new StepNotFoundError(runId, key);
      }

      const existing = persisted.steps[stepIndex]!;
      persisted.steps[stepIndex] = cloneSession({
        ...existing,
        ...patch,
        index: existing.index,
        key: existing.key,
        kind: existing.kind,
        name: existing.name,
        startedAt: existing.startedAt,
        epoch: existing.epoch,
      });
      persisted.runState.updatedAt = Date.now();
      runs[runId] = persisted;
      writeRuns(session, runs);
    });
  }

  async reserveSteps(runId: string, count: number): Promise<number[]> {
    if (count <= 0) {
      return [];
    }

    let indices: number[] = [];
    await this.mutateSession((session) => {
      const runs = readRuns(session);
      const persisted = runs[runId];
      if (!persisted) {
        throw new RunNotFoundError(runId);
      }

      const start = persisted.steps.length;
      const now = Date.now();
      const epoch = persisted.runState.runEpoch ?? 0;
      indices = [];

      for (let i = 0; i < count; i++) {
        const index = start + i;
        indices.push(index);
        persisted.steps.push({
          index,
          key: `__reserve:${runId}:${index}`,
          kind: 'tool',
          name: '__reserve',
          status: 'running',
          startedAt: now,
          epoch,
        });
      }

      persisted.runState.updatedAt = now;
      runs[runId] = persisted;
      writeRuns(session, runs);
    });
    return indices;
  }

  async getSteps(runId: string): Promise<StepRecord[]> {
    const session = await this.requireSession();
    const persisted = getPersistedRun(session, runId);
    if (!persisted) {
      return [];
    }
    return persisted.steps.map((step) => cloneSession(step));
  }

  async getRunState(runId: string): Promise<RunState | null> {
    const session = await this.sessionStore.get(this.sessionId);
    if (!session) return null;
    const persisted = getPersistedRun(session, runId);
    if (!persisted?.runState) return null;
    return cloneSession(persisted.runState);
  }

  /** Publish the run, transcript and pending input in the same session CAS. */
  async openTurn(
    state: RunState,
    mirror: (session: Session) => void,
    prune: boolean,
    guard?: RunWriteGuard,
  ): Promise<Session> {
    let version: number | undefined;
    const session = await mutateSessionWithRetry(this.sessionStore, this.sessionId, (session) => {
      const runs = readRuns(session);
      const existing = runs[state.runId];
      assertRunLease(state.runId, existing?.runState, guard);
      const runState = nextVersion(state, existing?.runState);
      version = runState.version;
      mirror(session);
      const steps = existing?.steps ?? [];
      runs[state.runId] = { runState, steps: prune ? retainedSteps(steps, state.runEpoch!) : steps };
      writeRuns(session, runs);
    });
    state.version = version;
    return session;
  }

  putRunState(state: RunState, guard?: RunWriteGuard): Promise<void> {
    // Tools that run in parallel save the same `state`. Each save needs the version of the one before.
    const saved = this.lastSave.then(() => this.saveRunState(state, guard));
    this.lastSave = saved.catch(() => undefined);
    return saved;
  }

  private async saveRunState(state: RunState, guard?: RunWriteGuard): Promise<void> {
    let version: number | undefined;
    await this.mutateSession((session) => {
      const runs = readRuns(session);
      const existing = runs[state.runId];
      assertRunLease(state.runId, existing?.runState, guard);
      const runState = nextVersion({ ...state, updatedAt: Date.now() }, existing?.runState);
      version = runState.version;
      runs[state.runId] = { runState, steps: existing?.steps ?? [] };
      writeRuns(session, runs);
    });
    state.version = version;
  }

  renewLease(runId: string, holder: string, leaseExpiresAt: number): Promise<boolean> {
    return this.changeLease(runId, (state) => {
      if (!holdsRunLease(state, holder)) return false;
      state.leaseExpiresAt = leaseExpiresAt;
      return true;
    });
  }

  transferLease(runId: string, from: string, to: string): Promise<boolean> {
    return this.changeLease(runId, (state) => {
      if (state?.leaseHolder !== from) return false;
      state.leaseHolder = to;
      return true;
    });
  }

  /** Saves what `change` did, or leaves the session untouched when it returns false. */
  private async changeLease(
    runId: string,
    change: (state: RunState | undefined) => boolean,
  ): Promise<boolean> {
    const lost = new Error(`Lease of run ${runId} is held elsewhere`);
    try {
      await this.mutateSession((session) => {
        // Throwing skips the save, so the new holder's session is not touched.
        if (!change(getPersistedRun(session, runId)?.runState)) throw lost;
      });
      return true;
    } catch (error) {
      if (error === lost) return false;
      throw error;
    }
  }

  async initRun(state: RunState): Promise<void> {
    await this.mutateSession((session) => {
      const runs = readRuns(session);
      const runState = nextVersion({ ...state, version: undefined }, runs[state.runId]?.runState);
      runs[state.runId] = { runState, steps: [] };
      writeRuns(session, runs);
    });
    state.version = 1;
  }

  async pruneStepsBeforeEpoch(runId: string, keepEpoch: number): Promise<void> {
    await this.mutateSession((session) => {
      const runs = readRuns(session);
      const persisted = runs[runId];
      if (!persisted) {
        return;
      }

      persisted.steps = retainedSteps(persisted.steps, keepEpoch);
      persisted.runState.updatedAt = Date.now();
      runs[runId] = persisted;
      writeRuns(session, runs);
    });
  }

  async *listRuns(filter: RunFilter): AsyncIterable<RunRef> {
    const sessions = await this.sessionStore.list();
    for (const session of sessions) {
      const runs = readRuns(session);
      for (const persisted of Object.values(runs)) {
        if (!runMatchesFilter(persisted.runState, filter)) continue;
        yield cloneSession(toRunRef(persisted.runState, session.id));
      }
    }
  }

  async deleteRun(runId: string, options?: DeleteRunOptions): Promise<void> {
    const located = await this.findRunSession(runId);
    if (!located) {
      throw new RunNotFoundError(runId);
    }

    await this.mutateSession((session) => {
      const runs = readRuns(session);
      const existing = runs[runId];
      if (!existing) {
        throw new RunNotFoundError(runId);
      }
      if (!isTerminalRunStatus(existing.runState.status) && !options?.force) {
        throw new RunNotTerminalError(runId, existing.runState.status);
      }
      delete runs[runId];
      writeRuns(session, runs);
    }, located);
  }

  private async findRunSession(runId: string): Promise<string | null> {
    const bound = await this.sessionStore.get(this.sessionId);
    if (bound && getPersistedRun(bound, runId)) {
      return this.sessionId;
    }

    const sessions = await this.sessionStore.list();
    for (const session of sessions) {
      if (session.id === this.sessionId) continue;
      if (getPersistedRun(session, runId)) {
        return session.id;
      }
    }
    return null;
  }

  private async requireSession(sessionId: string = this.sessionId): Promise<Session> {
    const session = await this.sessionStore.get(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    return session;
  }
}


function retainedSteps(steps: StepRecord[], epoch: number): StepRecord[] {
  return steps
    .filter(step => step.epoch === undefined || step.epoch >= epoch)
    .map((step, index) => ({ ...step, index }));
}
