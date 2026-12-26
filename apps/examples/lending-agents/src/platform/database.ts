import { Pool } from 'pg';

/** Tables this project owns. Kuralle's Postgres stores create their own tables. */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS conversation_messages (
  id BIGSERIAL PRIMARY KEY,
  message_key TEXT NOT NULL UNIQUE,
  customer_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  text TEXT NOT NULL,
  tools TEXT[] NOT NULL DEFAULT '{}',
  at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS conversation_messages_customer ON conversation_messages (customer_id, id);

CREATE TABLE IF NOT EXISTS outreach (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  topic TEXT NOT NULL,
  reason TEXT NOT NULL,
  details JSONB NOT NULL,
  requested_by_customer BOOLEAN NOT NULL,
  run_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'scheduled'
    CHECK (status IN ('scheduled', 'composed', 'delivered', 'skipped', 'failed')),
  text TEXT,
  outcome TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  leased_until TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS outreach_due ON outreach (run_at) WHERE status IN ('scheduled', 'composed');
CREATE INDEX IF NOT EXISTS outreach_customer ON outreach (customer_id);

CREATE TABLE IF NOT EXISTS feedback (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('rating', 'outcome')),
  value TEXT NOT NULL,
  comment TEXT,
  at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS conversation_reviews (
  id BIGSERIAL PRIMARY KEY,
  customer_id TEXT NOT NULL,
  through_message_id BIGINT NOT NULL,
  overall DOUBLE PRECISION NOT NULL,
  scores JSONB NOT NULL,
  summary TEXT NOT NULL,
  used_in_version INTEGER,
  at TIMESTAMPTZ NOT NULL,
  UNIQUE (customer_id, through_message_id)
);

CREATE TABLE IF NOT EXISTS playbooks (
  version INTEGER PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('proposed', 'active', 'retired', 'rejected')),
  lessons JSONB NOT NULL,
  evaluation JSONB,
  decided_by TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  decided_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS playbooks_one_active ON playbooks (status) WHERE status = 'active';
`;

/** Held while creating tables, so replicas that start together do not race. Any constant works. */
const MIGRATION_LOCK = 748_201;

export async function openDatabase(url: string): Promise<Pool> {
  const pool = new Pool({ connectionString: url, max: 10, connectionTimeoutMillis: 8_000 });
  pool.on('error', (error) => console.error(JSON.stringify({ event: 'database_connection_lost', error: error.message })));
  await createTables(pool);
  return pool;
}

async function createTables(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK]);
    await client.query(SCHEMA);
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK]);
    client.release();
  }
}
