import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  awaitStoresReady,
  PostgresDeploymentStore,
  PostgresExtractedValueStore,
  PostgresPersistentMemoryStore,
  PostgresRunStore,
  PostgresSessionStore,
  PostgresThreadExecutionCoordinator,
  PostgresTraceStore,
} from '../index.js';

interface QueryClient {
  query(text: string, params?: unknown[]): Promise<{ rows: unknown[]; rowCount: number }>;
}

const eagerStores: Array<[string, (client: QueryClient) => { ready: Promise<void> }]> = [
  ['PostgresSessionStore', (client) => new PostgresSessionStore({ client })],
  ['PostgresRunStore', (client) => new PostgresRunStore({ client })],
  ['PostgresExtractedValueStore', (client) => new PostgresExtractedValueStore({ client })],
  ['PostgresPersistentMemoryStore', (client) => new PostgresPersistentMemoryStore({ client })],
  ['PostgresTraceStore', (client) => new PostgresTraceStore({ client })],
  ['PostgresDeploymentStore', (client) => new PostgresDeploymentStore({ client, autoMigrate: true })],
  [
    'PostgresThreadExecutionCoordinator',
    (client) => new PostgresThreadExecutionCoordinator({ client }),
  ],
];

const pgError = (code: string) => Object.assign(new Error(`postgres ${code}`), { code });

/** Answers every statement with no rows, except that the first DDL statements fail with `failures`. */
function queryClient(failures: Error[] = []) {
  const log: string[] = [];
  const client: QueryClient = {
    async query(text, params) {
      const sql = text.trim();
      log.push(params?.length ? `${sql} <- ${params.join(', ')}` : sql);
      const failure = /^(CREATE|ALTER)/.test(sql) ? failures.shift() : undefined;
      if (failure) throw failure;
      return { rows: [], rowCount: 0 };
    },
  };
  return { client, log };
}

/** A pool that lends one connection, and records whether it came back. */
function poolClient(failures?: Error[]) {
  const connection = queryClient(failures);
  const lent = { open: 0 };
  const client = {
    async query(): Promise<never> {
      throw new Error('DDL must run on the connection that holds the lock');
    },
    async connect() {
      lent.open += 1;
      return { ...connection.client, release: () => void (lent.open -= 1) };
    },
  };
  return { client, log: connection.log, lent };
}

describe.each(eagerStores)('%s', (_name, create) => {
  let unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => void unhandled.push(reason);
  beforeEach(() => {
    unhandled = [];
    process.on('unhandledRejection', onUnhandled);
  });
  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
  });

  it('is ready once its tables exist', async () => {
    const { client, log } = queryClient();
    const store = create(client);
    await store.ready;
    expect(log.some((sql) => sql.startsWith('CREATE TABLE'))).toBe(true);
  });

  it('creates tables of a pool in one transaction, under an advisory lock', async () => {
    const { client, log, lent } = poolClient();
    await create(client).ready;
    expect(log[0]).toBe('BEGIN');
    expect(log[1]).toMatch(/^SELECT pg_advisory_xact_lock\(hashtext\(\$1\)\) <- kuralle_migrate:/);
    expect(log.findIndex((sql) => sql.startsWith('CREATE'))).toBeGreaterThan(
      log.findLastIndex((sql) => sql.includes('pg_advisory_xact_lock')),
    );
    expect(log.at(-1)).toBe('COMMIT');
    expect(lent.open).toBe(0);
  });

  it.each(['23505', '42P07', '40P01'])('recovers when another replica wins the race (%s)', async (code) => {
    // Replicas that move in step can lose the race for one object after another.
    await create(queryClient([pgError(code), pgError(code), pgError(code)]).client).ready;
  });

  it('keeps a failed migration quiet until ready is awaited', async () => {
    const { client, log, lent } = poolClient([pgError('42501')]);
    const store = create(client);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(unhandled).toEqual([]);
    await expect(store.ready).rejects.toMatchObject({ code: '42501' });
    expect(log.at(-1)).toBe('ROLLBACK');
    expect(lent.open).toBe(0);
  });
});

describe('awaitStoresReady', () => {
  it('waits for every store and rejects with a migration error', async () => {
    const good = queryClient();
    await awaitStoresReady(...eagerStores.map(([, create]) => create(good.client)));
    const bad = new PostgresSessionStore({ client: queryClient([pgError('42501')]).client });
    await expect(
      awaitStoresReady(new PostgresTraceStore({ client: good.client }), bad),
    ).rejects.toMatchObject({ code: '42501' });
  });
});
