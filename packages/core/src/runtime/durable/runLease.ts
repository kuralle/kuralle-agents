import type { RunState } from './types.js';
import { RunLeaseLostError, type RunStore, type RunWriteGuard } from './RunStore.js';
import { StaleWriteError } from '../../session/SessionStore.js';

export const DEFAULT_RUN_LEASE_TTL_MS = 30_000;

export function isRunLeaseStale(leaseExpiresAt: number | undefined, now: number): boolean {
  return leaseExpiresAt != null && leaseExpiresAt < now;
}

export function takeRunLease(state: RunState, holder: string, ttlMs: number, now: number): void {
  state.leaseHolder = holder;
  state.leaseExpiresAt = now + ttlMs;
}

export function clearRunLease(state: RunState): void {
  delete state.leaseHolder;
  delete state.leaseExpiresAt;
}

export function holdsRunLease(state: RunState | null | undefined, holder: string): state is RunState {
  return state?.status === 'running' && state.leaseHolder === holder;
}

/** A turn's view of its run store. It keeps the lease fresh for as long as the turn runs. */
export interface LeasedRunStore extends RunStore {
  /** Ends renewal and waits for a renewal already under way, so nothing is written afterwards. */
  stopRenewing(): Promise<void>;
}

/** Stores call this inside the write that `guard` protects. */
export function assertRunLease(
  runId: string,
  saved: Pick<RunState, 'leaseHolder'> | null | undefined,
  guard: RunWriteGuard | undefined,
): void {
  if (guard && saved?.leaseHolder !== guard.leaseHolder) throw new RunLeaseLostError(runId);
}

/**
 * Wraps the store of one turn. Every save of the run refreshes the lease, and a timer renews it
 * while the turn waits for a model or a tool. Renewals and the turn's own writes run one at a time,
 * so a renewal cannot make a save of the same turn stale.
 *
 * Until the turn releases the lease, it can save the run or start a step only while it still holds
 * it. The outcome of a tool that already ran is always recorded: it is a fact, whoever holds the run.
 */
export function wrapWithRunLease(
  inner: RunStore,
  opts: {
    holder: string;
    ttlMs: number;
    state: RunState;
    now?: () => number;
    /** Called once, when another process turns out to hold the run. */
    onLost?: (error: RunLeaseLostError) => void;
  },
): LeasedRunStore {
  const now = opts.now ?? Date.now;
  const renewEveryMs = Math.max(10, Math.floor(opts.ttlMs / 3));
  let live = opts.state;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let released = false;
  let lost: RunLeaseLostError | undefined;
  let tail: Promise<unknown> = Promise.resolve();

  const exclusive = <T>(write: () => Promise<T>): Promise<T> => {
    const result = tail.then(write);
    tail = result.catch(() => undefined);
    return result;
  };

  const disarm = () => {
    clearTimeout(timer);
    timer = undefined;
  };

  const lose = (error: RunLeaseLostError) => {
    if (lost) return;
    lost = error;
    stopped = true;
    disarm();
    opts.onLost?.(error);
  };

  const held = <T>(write: (guard?: RunWriteGuard) => Promise<T>): Promise<T> =>
    exclusive(async () => {
      if (lost) throw lost;
      if (released) return write();
      const guard = { leaseHolder: opts.holder };
      try {
        if (!inner.guardsWrites) {
          const saved = await inner.getRunState(live.runId);
          // A store that keeps the object itself, not a copy, cannot show another holder.
          if (saved !== live) assertRunLease(live.runId, saved, guard);
        }
        return await write(guard);
      } catch (error) {
        if (error instanceof RunLeaseLostError) lose(error);
        throw error;
      }
    });

  const arm = () => {
    disarm();
    if (stopped || !holdsRunLease(live, opts.holder)) return;
    const armed = setTimeout(() => {
      void exclusive(async () => {
        // A save that ran first has already refreshed or released the lease.
        if (timer !== armed) return;
        if (await renew()) arm();
        else lose(new RunLeaseLostError(live.runId));
      });
    }, renewEveryMs);
    timer = armed;
    (armed as { unref?: () => void }).unref?.();
  };

  /** False when the lease is no longer ours. A store that is briefly unavailable is tried again. */
  const renew = async (): Promise<boolean> => {
    try {
      return await renewRunLease(inner, live, opts.holder, now() + opts.ttlMs);
    } catch (error) {
      if (error instanceof StaleWriteError) return false;
      console.warn(`[Kuralle] could not renew the lease of run ${live.runId}; trying again:`, error);
      return true;
    }
  };

  const wrapped: LeasedRunStore = {
    appendStep: (runId, record) => held((guard) => inner.appendStep(runId, record, guard)),
    finalizeStep: (runId, key, patch) =>
      patch.status === 'running'
        ? held((guard) => inner.finalizeStep(runId, key, patch, guard))
        : exclusive(() => inner.finalizeStep(runId, key, patch)),
    getSteps: (runId) => inner.getSteps(runId),
    getRunState: (runId) => inner.getRunState(runId),
    putRunState: (state) =>
      held(async (guard) => {
        if (state.leaseHolder !== undefined || state.leaseExpiresAt !== undefined) {
          takeRunLease(state, opts.holder, opts.ttlMs, now());
        }
        await inner.putRunState(state, guard);
        live = state;
        if (state.leaseHolder === undefined) released = true;
        arm();
      }),
    listRuns: (filter) => inner.listRuns(filter),
    deleteRun: (runId, options) => exclusive(() => inner.deleteRun(runId, options)),
    stopRenewing: async () => {
      stopped = true;
      disarm();
      await tail;
      // The turn is over. A call it left behind may record its outcome, but must not save the run:
      // the next turn may have changed it.
      lost ??= new RunLeaseLostError(live.runId);
    },
  };

  if (inner.initRun) {
    wrapped.initRun = (state) => exclusive(() => inner.initRun!(state));
  }
  if (inner.pruneStepsBeforeEpoch) {
    wrapped.pruneStepsBeforeEpoch = (runId, keepEpoch) =>
      exclusive(() => inner.pruneStepsBeforeEpoch!(runId, keepEpoch));
  }
  if (inner.reserveSteps) {
    wrapped.reserveSteps = (runId, count) => exclusive(() => inner.reserveSteps!(runId, count));
  }

  arm();
  return wrapped;
}

/** Takes the run from `from`. Returns false when the run changed meanwhile, so nothing was written. */
export async function transferRunLease(
  store: RunStore,
  runId: string,
  from: string,
  to: string,
): Promise<boolean> {
  if (store.transferLease) return store.transferLease(runId, from, to);
  const saved = await store.getRunState(runId);
  if (saved?.leaseHolder !== from) return false;
  try {
    await store.putRunState({ ...saved, leaseHolder: to }, { leaseHolder: from });
    return true;
  } catch (error) {
    if (error instanceof RunLeaseLostError || error instanceof StaleWriteError) return false;
    throw error;
  }
}

/** Extends the lease in the store. Returns false when `holder` no longer holds it. */
async function renewRunLease(
  store: RunStore,
  live: RunState,
  holder: string,
  leaseExpiresAt: number,
): Promise<boolean> {
  if (store.renewLease) return store.renewLease(live.runId, holder, leaseExpiresAt);

  // Write back what is saved, not `live`: the turn may be halfway through changing it.
  const saved = await store.getRunState(live.runId);
  if (!holdsRunLease(saved, holder)) return false;
  const read: Record<string, unknown> = { ...saved };
  saved.leaseExpiresAt = leaseExpiresAt;
  await store.putRunState(saved);

  // A store with optimistic concurrency stamps its new version on the object it saved. The turn's
  // next save needs that version too, unless `live` was already behind: that save must still fail.
  const turn = live as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(saved)) {
    if (key === 'leaseExpiresAt' || value === read[key]) continue;
    if (turn[key] === read[key]) turn[key] = value;
  }
  return true;
}
