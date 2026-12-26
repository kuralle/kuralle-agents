interface MigrationClient {
  query(text: string, params?: unknown[]): Promise<unknown>;
}

interface Pool<C> {
  connect(): Promise<C & { release(): void }>;
}

/** `pg.Client` also has `connect()`, but there it opens the client itself instead of lending one. */
export function isPool<C extends object>(client: C): client is C & Pool<C> {
  return (
    typeof (client as { connect?: unknown }).connect === 'function' &&
    !('connectionParameters' in client)
  );
}

/**
 * Another replica created the same object first (unique_violation or duplicate_table, depending on
 * how far this session got), or its DDL took the same locks in another order (deadlock_detected).
 */
const MIGRATION_RACE_CODES = new Set(['23505', '42P07', '40P01']);

function isMigrationRace(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && MIGRATION_RACE_CODES.has(code);
}

async function migrateOnce<C extends MigrationClient>(
  client: C,
  tables: readonly string[],
  run: (client: C) => Promise<void>,
): Promise<void> {
  if (!isPool(client)) return run(client);
  const connection = await client.connect();
  try {
    await connection.query('BEGIN');
    // One lock per table, always in the same order: stores that share a table wait for each other.
    for (const table of [...new Set(tables)].sort()) {
      await connection.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`kuralle_migrate:${table}`]);
    }
    await run(connection);
    await connection.query('COMMIT');
  } catch (error) {
    try {
      await connection.query('ROLLBACK');
    } catch {
      /* the original error is the one to surface */
    }
    throw error;
  } finally {
    connection.release();
  }
}

/** More than any store has objects to create, so losing a race for each of them still finishes. */
const MIGRATION_ATTEMPTS = 20;

/**
 * Runs idempotent DDL so that replicas which start together do not break each other.
 *
 * `CREATE TABLE IF NOT EXISTS` is not safe to run concurrently: two sessions can both find the
 * table missing, and the slower one fails on a catalog constraint. A pool runs the DDL in one
 * transaction under an advisory lock. A single connection cannot hold a transaction of its own
 * without taking over the caller's, so it relies on retries. PostgreSQL reports a lost race only
 * after the winner commits, so each retry finds that object in place and gets further.
 */
export async function runMigration<C extends MigrationClient>(
  client: C,
  tables: readonly string[],
  run: (client: C) => Promise<void>,
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await migrateOnce(client, tables, run);
    } catch (error) {
      if (!isMigrationRace(error) || attempt >= MIGRATION_ATTEMPTS) throw error;
    }
  }
}

/**
 * The `ready` promise of a store. A constructor starts it before the caller can await it, so a
 * failure is marked as handled here. Awaiting `ready`, or using the store, still rejects.
 */
export function startMigration(enabled: boolean, migrate: () => Promise<void>): Promise<void> {
  const ready = enabled ? migrate() : Promise.resolve();
  ready.catch(() => undefined);
  return ready;
}

/** Waits until every store has its tables. Rejects with the first migration error. */
export async function awaitStoresReady(...stores: Array<{ ready: Promise<void> }>): Promise<void> {
  await Promise.all(stores.map((store) => store.ready));
}
