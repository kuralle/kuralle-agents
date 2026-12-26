import type { RunState } from './types.js';
import type { RunStore } from './RunStore.js';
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

/**
 * Wraps the store of one turn. Every save of the run refreshes the lease, and a timer renews it
 * while the turn waits for a model or a tool. Renewals and the turn's own writes run one at a time,
 * so a renewal cannot make a save of the same turn stale.
 */
export function wrapWithRunLease(
  inner: RunStore,
  opts: { holder: string; ttlMs: number; state: RunState; now?: () => number },
): LeasedRunStore {
  const now = opts.now ?? Date.now;
  const renewEveryMs = Math.max(10, Math.floor(opts.ttlMs / 3));
  let live = opts.state;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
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

  const arm = () => {
    disarm();
    if (stopped || !holdsRunLease(live, opts.holder)) return;
    const armed = setTimeout(() => {
      void exclusive(async () => {
        // A save that ran first has already refreshed or released the lease.
        if (timer !== armed) return;
        if (await renew()) arm();
        else stopped = true;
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
    appendStep: (runId, record) => exclusive(() => inner.appendStep(runId, record)),
    finalizeStep: (runId, key, patch) => exclusive(() => inner.finalizeStep(runId, key, patch)),
    getSteps: (runId) => inner.getSteps(runId),
    getRunState: (runId) => inner.getRunState(runId),
    putRunState: (state) =>
      exclusive(async () => {
        if (state.leaseHolder !== undefined || state.leaseExpiresAt !== undefined) {
          takeRunLease(state, opts.holder, opts.ttlMs, now());
        }
        await inner.putRunState(state);
        live = state;
        arm();
      }),
    listRuns: (filter) => inner.listRuns(filter),
    deleteRun: (runId, options) => exclusive(() => inner.deleteRun(runId, options)),
    stopRenewing: async () => {
      stopped = true;
      disarm();
      await tail;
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
