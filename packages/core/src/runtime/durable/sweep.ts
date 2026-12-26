import type { TurnHandle } from '../../types/stream.js';
import type { TurnResult } from '../../types/channel.js';
import type { RunOptions } from '../Runtime.js';
import type { RunStore } from './RunStore.js';
import type { RunRef, RunState, SignalDelivery } from './types.js';
import { deadlineExpiryDelivery } from './deadlineExpiry.js';
import { isRunLeaseStale } from './runLease.js';

export interface SweepRuntime {
  run(opts: RunOptions): TurnHandle;
  getRunStore(sessionId?: string): RunStore;
}

/** A run the sweep continued, with the reply it produced. */
export interface RecoveredRunOutcome {
  ref: RunRef;
  result: TurnResult;
}

/** Options of `Runtime.run` that belong to the caller, which a sweep cannot supply itself. */
export type SweepRunOptions = Partial<
  Pick<RunOptions, 'callerInstructions' | 'userId' | 'deployment' | 'abortSignal'>
>;

/** Lets the host give each swept run what a normal turn of that conversation gets. */
export interface SweepRunHooks {
  /** Options for this run, read just before it continues. If it throws, the run is a failure. */
  runOptions?: (
    ref: RunRef,
  ) => SweepRunOptions | undefined | Promise<SweepRunOptions | undefined>;
  /**
   * Wraps the run and the delivery of its reply, for example in a lock shared by your processes.
   * Call `run` once you hold the lock: it checks the run again and does nothing if another process
   * has moved it on. Return without calling `run` to leave the run for a later sweep.
   */
  aroundRun?: (ref: RunRef, run: () => Promise<void>) => Promise<void>;
}

export interface RecoverOrphanedRunsOptions extends SweepRunHooks {
  olderThan?: Date | number;
  /**
   * Called with each recovered run's reply, so the host can send it: the caller that started the
   * turn is gone. If it throws, the run is reported as a failure.
   */
  onRecovered?: (entry: RecoveredRunOutcome) => void | Promise<void>;
}

export interface RecoverOrphanedRunsReport {
  recovered: RunRef[];
  /** Same runs as `recovered`, with their replies. */
  outcomes: RecoveredRunOutcome[];
  /** Runs left alone: another process holds them, or finished them before this sweep got there. */
  skippedLive: number;
}

export interface SweepDeadlinesOptions extends SweepRunHooks {
  now?: Date | number;
  /** Called with the reply each expired run produced. If it throws, the run is reported as a failure. */
  onDelivered?: (entry: RecoveredRunOutcome) => void | Promise<void>;
}

function toEpoch(value: Date | number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  return value instanceof Date ? value.getTime() : value;
}

async function drainTurn(handle: TurnHandle): Promise<TurnResult> {
  for await (const _part of handle.events) {
    void _part;
  }
  return await handle;
}

async function collectRefs(
  store: RunStore,
  filter: Parameters<RunStore['listRuns']>[0],
): Promise<RunRef[]> {
  const refs: RunRef[] = [];
  for await (const ref of store.listRuns(filter)) {
    refs.push(ref);
  }
  return refs;
}

/** Continues one run. Returns `undefined` when it no longer needs this sweep. */
async function continueRun(args: {
  runtime: SweepRuntime;
  ref: RunRef;
  sessionId: string;
  hooks: SweepRunHooks;
  stillDue: (state: RunState) => boolean;
  signalDelivery?: SignalDelivery;
  deliver?: (entry: RecoveredRunOutcome) => void | Promise<void>;
}): Promise<RecoveredRunOutcome | undefined> {
  const { runtime, ref, sessionId, hooks, signalDelivery, stillDue, deliver } = args;
  let outcome: RecoveredRunOutcome | undefined;
  const run = async (): Promise<void> => {
    // The listing is old by now: earlier runs and the host's lock both take time.
    const state = await runtime.getRunStore(sessionId).getRunState(ref.runId);
    if (!state || !stillDue(state)) return;
    const options = await hooks.runOptions?.(ref);
    const result = await drainTurn(
      runtime.run({ ...options, sessionId, runId: ref.runId, signalDelivery }),
    );
    const entry = { ref, result };
    await deliver?.(entry);
    outcome = entry;
  };
  await (hooks.aroundRun ? hooks.aroundRun(ref, run) : run());
  return outcome;
}

/**
 * Re-enter `running` runs whose execution lease is stale (crashed replica).
 * Live leases are left alone. Re-entry is `Runtime.run({ sessionId, runId })`
 * — the same fail-closed resume path as any other addressed run.
 */
export async function recoverOrphanedRuns(
  runtime: SweepRuntime,
  options: RecoverOrphanedRunsOptions = {},
): Promise<RecoverOrphanedRunsReport> {
  const cutoff = toEpoch(options.olderThan, Date.now());
  const store = runtime.getRunStore();
  const running = await collectRefs(store, { status: 'running' });
  const outcomes: RecoveredRunOutcome[] = [];
  let skippedLive = 0;
  const failures: unknown[] = [];

  for (const ref of running) {
    if (!isRunLeaseStale(ref.leaseExpiresAt, cutoff)) {
      skippedLive += 1;
      continue;
    }
    if (!ref.sessionId) {
      failures.push(new Error(`Orphaned run ${ref.runId} has no sessionId`));
      continue;
    }
    try {
      const outcome = await continueRun({
        runtime,
        ref,
        sessionId: ref.sessionId,
        hooks: options,
        stillDue: (state) =>
          state.status === 'running' && isRunLeaseStale(state.leaseExpiresAt, cutoff),
        deliver: options.onRecovered,
      });
      if (outcome) outcomes.push(outcome);
      else skippedLive += 1;
    } catch (error) {
      failures.push(error);
    }
  }

  if (failures.length > 0) {
    throw new AggregateError(failures, `recoverOrphanedRuns failed for ${failures.length} run(s)`);
  }
  return { recovered: outcomes.map((outcome) => outcome.ref), outcomes, skippedLive };
}

/**
 * Deliver the timeout outcome to paused runs whose `waitingFor.deadline` is in
 * the past. InterruptRequest has no configured outcome field; the default is a
 * structured deny (`reason: 'deadline-expired'`) through signalDelivery.
 */
export async function sweepDeadlines(
  runtime: SweepRuntime,
  options: SweepDeadlinesOptions = {},
): Promise<RunRef[]> {
  const now = toEpoch(options.now, Date.now());
  const store = runtime.getRunStore();
  const expired = await collectRefs(store, {
    status: 'paused',
    deadlineBefore: new Date(now),
  });
  const delivered: RunRef[] = [];
  const failures: unknown[] = [];

  for (const ref of expired) {
    const waitingFor = ref.waitingFor;
    if (!waitingFor || !ref.sessionId) {
      failures.push(new Error(`Paused run ${ref.runId} is missing sessionId or waitingFor`));
      continue;
    }
    try {
      const outcome = await continueRun({
        runtime,
        ref,
        sessionId: ref.sessionId,
        hooks: options,
        stillDue: (state) =>
          state.status === 'paused' && state.waitingFor?.requestId === waitingFor.requestId,
        signalDelivery: deadlineExpiryDelivery(waitingFor),
        deliver: options.onDelivered,
      });
      if (outcome) delivered.push(ref);
    } catch (error) {
      failures.push(error);
    }
  }

  if (failures.length > 0) {
    throw new AggregateError(failures, `sweepDeadlines failed for ${failures.length} run(s)`);
  }
  return delivered;
}
