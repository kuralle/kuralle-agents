import { describe, expect, it } from 'bun:test';
import { LogConflictError, type StepRecord } from '@kuralle-agents/core';
import { PostgresRunStore } from '../PostgresRunStore.js';

const step: StepRecord = {
  index: 0,
  key: 'charge-1',
  kind: 'tool',
  name: 'charge',
  status: 'running',
  startedAt: 1,
  epoch: 0,
};

/**
 * Models the steps table: its primary key (run_id, index), and what an insert does when the slot is
 * taken. A plain insert fails, which PostgreSQL writes to its log. An upsert applies its WHERE.
 */
function stepsTable(slots: Array<{ index: number; name: string }>) {
  const queries: string[] = [];
  const errors: string[] = [];
  const client = {
    async query(text: string, params: unknown[] = []) {
      const sql = text.trim();
      queries.push(sql);
      if (sql.startsWith('SELECT')) {
        return { rows: [{ count: slots.length }], rowCount: 1 };
      }
      const [, index, , , name] = params as [string, number, string, string, string];
      const taken = slots.find((slot) => slot.index === index);
      if (!taken) {
        slots.push({ index, name });
        return { rows: [{ index }], rowCount: 1 };
      }
      if (!sql.includes('ON CONFLICT (run_id, index) DO UPDATE')) {
        errors.push('23505');
        throw Object.assign(new Error('duplicate key value'), { code: '23505' });
      }
      if (sql.includes(`.name = '__reserve'`) && taken.name !== '__reserve') {
        return { rows: [], rowCount: 0 };
      }
      taken.name = name;
      return { rows: [{ index }], rowCount: 1 };
    },
  };
  return { store: new PostgresRunStore({ client, autoMigrate: false }), queries, errors, slots };
}

describe('PostgresRunStore.appendStep', () => {
  it('fills a reserved slot in one query, without a duplicate-key error', async () => {
    const { store, queries, errors, slots } = stepsTable([{ index: 0, name: '__reserve' }]);
    await store.appendStep('run-1', step);
    expect(slots).toEqual([{ index: 0, name: 'charge' }]);
    expect(queries).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  it('rejects a slot that another step holds, and leaves that step alone', async () => {
    const { store, slots } = stepsTable([{ index: 0, name: 'refund' }]);
    await expect(store.appendStep('run-1', step)).rejects.toBeInstanceOf(LogConflictError);
    expect(slots).toEqual([{ index: 0, name: 'refund' }]);
  });
});
