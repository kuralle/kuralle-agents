import type { EffectClass } from './procedure.js';

export type EffectStatus = 'reserved' | 'dispatched' | 'committed' | 'unknown';

export interface DurableEffectRecord {
  effectId: string;
  toolName: string;
  effectClass: EffectClass;
  status: EffectStatus;
  result?: unknown;
  updatedAt: number;
}

/**
 * Compact recovery checkpoint written via `AIChatAgent.stash(checkpoint)`
 * on Cloudflare Durable Objects (and inspected in `onChatRecovery`).
 */
export interface FiberCheckpoint {
  version: 1;
  turnId: string;
  sessionId: string;
  activeAgentId: string;
  activeProcedures: string[];
  lastEffectId?: string;
  stashedAt: number;
}

export interface AtomicEffectLedger {
  listEffects(sessionId: string): DurableEffectRecord[];
  markUnknown(sessionId: string, effectId: string, now: number): void;
}

/**
 * Reconcile interrupted effects on Durable Object recovery (`onChatRecovery`).
 * Marks any unfinalized `non_idempotent_write` as `unknown` so it is never blindly
 * re-executed after an isolate eviction, while preserving `committed` results for replay.
 */
export function reconcileInterruptedEffects(
  ledger: AtomicEffectLedger,
  sessionId: string,
  now = Date.now(),
): { uncertain: DurableEffectRecord[]; committed: DurableEffectRecord[] } {
  const all = ledger.listEffects(sessionId);
  const uncertain: DurableEffectRecord[] = [];
  const committed: DurableEffectRecord[] = [];

  for (const eff of all) {
    if (eff.status === 'committed') {
      committed.push(eff);
    } else if (eff.status === 'dispatched' && eff.effectClass === 'non_idempotent_write') {
      ledger.markUnknown(sessionId, eff.effectId, now);
      uncertain.push({ ...eff, status: 'unknown', updatedAt: now });
    }
  }

  return { uncertain, committed };
}
