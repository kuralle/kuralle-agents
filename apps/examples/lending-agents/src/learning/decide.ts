import type { Pool, PoolClient } from 'pg';

export interface PlaybookSummary {
  version: number;
  status: 'proposed' | 'active' | 'retired' | 'rejected';
  lessons: { situation: string; guidance: string }[];
  evaluation: { reason: string } | null;
  decidedBy: string | null;
}

export async function listPlaybooks(database: Pool): Promise<PlaybookSummary[]> {
  const result = await database.query<PlaybookSummary>(
    `SELECT version, status, lessons, evaluation, decided_by AS "decidedBy" FROM playbooks ORDER BY version`,
  );
  return result.rows;
}

/** Puts a proposed playbook into use and retires the one before it. */
export function approve(database: Pool, version: number, by: string): Promise<void> {
  return inTransaction(database, async (client) => {
    await retireActive(client);
    await activate(client, version, 'proposed', by);
  });
}

export async function reject(database: Pool, version: number, by: string): Promise<void> {
  const result = await database.query(
    `UPDATE playbooks SET status = 'rejected', decided_by = $2, decided_at = now() WHERE version = $1 AND status = 'proposed'`,
    [version, by],
  );
  if (result.rowCount !== 1) throw new Error(`Version ${version} is not waiting for a decision.`);
}

/** Goes back to an earlier playbook, or to no lessons at all when `version` is 0. */
export function rollBack(database: Pool, version: number, by: string): Promise<void> {
  return inTransaction(database, async (client) => {
    await retireActive(client);
    if (version > 0) await activate(client, version, 'retired', by);
  });
}

async function retireActive(client: PoolClient): Promise<void> {
  await client.query(`UPDATE playbooks SET status = 'retired' WHERE status = 'active'`);
}

async function activate(client: PoolClient, version: number, from: 'proposed' | 'retired', by: string): Promise<void> {
  const result = await client.query(
    `UPDATE playbooks SET status = 'active', decided_by = $2, decided_at = now() WHERE version = $1 AND status = $3`,
    [version, by, from],
  );
  if (result.rowCount !== 1) throw new Error(`Version ${version} is not ${from}.`);
}

async function inTransaction(database: Pool, work: (client: PoolClient) => Promise<void>): Promise<void> {
  const client = await database.connect();
  try {
    await client.query('BEGIN');
    await work(client);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
