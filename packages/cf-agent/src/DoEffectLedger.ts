import {
  reconcileInterruptedEffects,
  type AtomicEffectLedger,
  type DurableEffectRecord,
  type EffectClass,
  type EffectStatus,
} from '@kuralle-agents/core';
import type { SqlExecutor } from './types.js';

/**
 * Synchronous, warm-cached Durable Object SQLite effect ledger (`kuralle_effects`).
 *
 * Hydrates once per DO wake (0 SQL reads on warm turns) and commits atomically via
 * `ctx.storage.transactionSync` when available, pairing directly with `AIChatAgent`'s
 * `this.stash()` + `onChatRecovery()` fiber lifecycle.
 */
export class DoEffectLedger implements AtomicEffectLedger {
  private initialized = false;
  private cache = new Map<string, Map<string, DurableEffectRecord>>();

  constructor(
    private readonly sql: SqlExecutor,
    private readonly txSync?: <T>(fn: () => T) => T,
  ) {}

  private ensureTable(): void {
    if (this.initialized) return;
    this.sql`CREATE TABLE IF NOT EXISTS kuralle_effects (
      session_id TEXT NOT NULL,
      effect_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      effect_class TEXT NOT NULL,
      status TEXT NOT NULL,
      result_json TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, effect_id)
    )`;
    this.initialized = true;
  }

  private hydrate(sessionId: string): Map<string, DurableEffectRecord> {
    const existing = this.cache.get(sessionId);
    if (existing) return existing;
    this.ensureTable();
    const rows = this.sql<{
      effect_id: string;
      tool_name: string;
      effect_class: string;
      status: string;
      result_json: string | null;
      updated_at: number;
    }>`SELECT effect_id, tool_name, effect_class, status, result_json, updated_at
      FROM kuralle_effects WHERE session_id = ${sessionId}`;
    const map = new Map<string, DurableEffectRecord>();
    for (const row of rows ?? []) {
      map.set(row.effect_id, {
        effectId: row.effect_id,
        toolName: row.tool_name,
        effectClass: row.effect_class as EffectClass,
        status: row.status as EffectStatus,
        ...(row.result_json != null ? { result: JSON.parse(row.result_json) } : {}),
        updatedAt: Number(row.updated_at),
      });
    }
    this.cache.set(sessionId, map);
    return map;
  }

  listEffects(sessionId: string): DurableEffectRecord[] {
    return [...this.hydrate(sessionId).values()];
  }

  upsert(sessionId: string, record: DurableEffectRecord): void {
    const write = () => {
      this.ensureTable();
      const resultJson = record.result === undefined ? null : JSON.stringify(record.result);
      this.sql`INSERT INTO kuralle_effects
        (session_id, effect_id, tool_name, effect_class, status, result_json, updated_at)
        VALUES (${sessionId}, ${record.effectId}, ${record.toolName}, ${record.effectClass}, ${record.status}, ${resultJson}, ${record.updatedAt})
        ON CONFLICT(session_id, effect_id) DO UPDATE SET
          status = excluded.status,
          result_json = excluded.result_json,
          updated_at = excluded.updated_at`;
    };
    if (this.txSync) this.txSync(write);
    else write();
    this.hydrate(sessionId).set(record.effectId, record);
  }

  markUnknown(sessionId: string, effectId: string, now: number): void {
    const existing = this.hydrate(sessionId).get(effectId);
    if (!existing) return;
    this.upsert(sessionId, { ...existing, status: 'unknown', updatedAt: now });
  }

  reconcile(sessionId: string): { uncertain: DurableEffectRecord[]; committed: DurableEffectRecord[] } {
    return reconcileInterruptedEffects(this, sessionId);
  }

  /** Clear warm memory cache (useful in tests simulating DO isolate eviction). */
  evictCache(): void {
    this.cache.clear();
  }
}
