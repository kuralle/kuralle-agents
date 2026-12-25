import { describe, expect, test } from 'bun:test';
import { DoEffectLedger } from '../DoEffectLedger.js';
import type { SqlExecutor } from '../types.js';

function createMockSql(): {
  sql: SqlExecutor;
  selectCount: () => number;
  rows: Map<string, Record<string, unknown>>;
} {
  const rows = new Map<string, Record<string, unknown>>();
  let selects = 0;
  const sql: SqlExecutor = (strings, ...values) => {
    const query = strings.join('?').trim();
    if (query.startsWith('CREATE TABLE')) return [];
    if (query.startsWith('SELECT')) {
      selects++;
      const sessionId = values[0];
      return [...rows.values()].filter((r) => r.session_id === sessionId);
    }
    if (query.startsWith('INSERT INTO kuralle_effects')) {
      const [session_id, effect_id, tool_name, effect_class, status, result_json, updated_at] = values;
      rows.set(`${session_id}:${effect_id}`, {
        session_id,
        effect_id,
        tool_name,
        effect_class,
        status,
        result_json,
        updated_at,
      });
      return [];
    }
    return [];
  };
  return { sql, selectCount: () => selects, rows };
}

describe('DoEffectLedger (Cloudflare DO transactionSync + warm cache + recovery)', () => {
  test('hydrates once per DO wake (0 warm SQL reads) and reconciles interrupted non_idempotent_write on eviction', () => {
    const mock = createMockSql();
    let txCount = 0;
    const ledger = new DoEffectLedger(mock.sql, (fn) => {
      txCount++;
      return fn();
    });

    ledger.upsert('sess-1', {
      effectId: 'eff-pay-1',
      toolName: 'charge_card',
      effectClass: 'non_idempotent_write',
      status: 'dispatched',
      updatedAt: 100,
    });
    expect(txCount).toBe(1);
    expect(mock.selectCount()).toBe(1);

    // Warm reads do ZERO SQL queries
    expect(ledger.listEffects('sess-1')).toHaveLength(1);
    expect(ledger.listEffects('sess-1')).toHaveLength(1);
    expect(mock.selectCount()).toBe(1);

    // Simulate DO isolate eviction + restart + onChatRecovery()
    ledger.evictCache();
    const { uncertain } = ledger.reconcile('sess-1');
    expect(mock.selectCount()).toBe(2); // 1 cold wake read
    expect(uncertain).toHaveLength(1);
    expect(uncertain[0]!.status).toBe('unknown');
    expect(ledger.listEffects('sess-1')[0]!.status).toBe('unknown');
  });
});
