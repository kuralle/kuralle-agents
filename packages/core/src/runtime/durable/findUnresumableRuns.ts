import type { SessionStore } from '../../session/SessionStore.js';
import { SessionRunStore } from './SessionRunStore.js';

export type UnresumableReason = 'legacy-approval';

export interface UnresumableRun {
  sessionId: string;
  runId: string;
  reason: UnresumableReason;
  waitingFor?: string;
  recordedSteps: number;
  updatedAt: number;
}

export async function findUnresumableRuns(
  sessionStore: SessionStore,
  options: { sessionIds?: string[] } = {},
): Promise<UnresumableRun[]> {
  const enumerator = new SessionRunStore(sessionStore, options.sessionIds?.[0] ?? '');
  const allow = options.sessionIds ? new Set(options.sessionIds) : undefined;
  const found: UnresumableRun[] = [];

  for await (const ref of enumerator.listRuns({})) {
    const sessionId = ref.sessionId;
    if (!sessionId) continue;
    if (allow && !allow.has(sessionId)) continue;

    const runStore = new SessionRunStore(sessionStore, sessionId);
    const runState = await runStore.getRunState(ref.runId);
    if (!runState) continue;
    const steps = await runStore.getSteps(ref.runId);
    const base = {
      sessionId,
      runId: ref.runId,
      recordedSteps: steps.length,
      updatedAt: runState.updatedAt,
    };

    if (runState.waitingFor && !runState.waitingFor.resumeKey) {
      found.push({
        ...base,
        reason: 'legacy-approval',
        waitingFor: runState.waitingFor.signalName,
      });
    }
  }

  return found;
}
