# @kuralle-agents/postgres-store

Postgres stores for Kuralle sessions, runs, memory, traces, and deployments.

## Install

```bash
npm install @kuralle-agents/postgres-store pg
```

Peers: `@kuralle-agents/core` and `pg@^8`.

## What it does

All stores can share one connection pool.

**Key exports:**

- **`PostgresSessionStore`** — `SessionStore` implementation for durable session persistence.
- **`PostgresRunStore`** — row-per-step `RunStore` (run state + journal), selected via `HarnessConfig.runStore`.
- **`PostgresTraceStore`** — independent native trace persistence and read API.
- **`PostgresExtractedValueStore`** — durable store for extractor output (cross-session memory).
- **`PostgresPersistentMemoryStore`** — `PersistentMemoryStore` for durable USER/MEMORY markdown blocks.
- **`PostgresDeploymentStore`** — immutable agent versions, releases, and sticky thread pins.

## Start-up and migrations

Each store has a public `ready` promise. It resolves when the store's tables exist, and rejects if they could not be created. Await it before you accept traffic:

```ts
import { awaitStoresReady } from '@kuralle-agents/postgres-store';

await awaitStoresReady(sessionStore, runStore, extractedValueStore);
```

`awaitStoresReady` rejects with the first error. A failed migration that you have not awaited yet does not raise an unhandled rejection. Every store method also waits for `ready`, so it rejects with the same error.

Several replicas can start at once:

- **With a `Pool`** — a store creates its tables in one transaction and holds `pg_advisory_xact_lock` for each table, so other replicas wait.
- **With a single `Client`** — the store does not open a transaction on your connection. If another replica creates the same object first, it tries again.

`PostgresDeploymentStore` creates tables only with `autoMigrate: true` or when you call `migrate()`. The other stores do so unless you set `autoMigrate: false`.

## Deployment store

The deployment store never changes an application database merely because it was constructed.
Apply its schema explicitly through your migration workflow:

```ts
import { Pool } from 'pg';
import {
  PostgresDeploymentStore,
  postgresDeploymentMigrationSql,
} from '@kuralle-agents/postgres-store';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const store = new PostgresDeploymentStore({ client: pool });

// Migration-generation script: write this result into a reviewed migration.
console.log(postgresDeploymentMigrationSql({ tablePrefix: 'kuralle_deploy' }));

// Explicit alternative for a dedicated database or controlled bootstrap job.
await store.migrate();
```

`autoMigrate: true` remains an opt-in convenience for ephemeral tests and dedicated databases. A
Prisma or Drizzle application should keep schema application in Prisma Migrate or Drizzle Kit. The
first-party store uses a `pg`-compatible connection; a project that wants all queries to go through
its ORM can implement the workerd-safe `DeploymentStore` port over its existing models.

## Session store

```ts
import { Pool } from 'pg';
import { createRuntime } from '@kuralle-agents/core';
import { PostgresSessionStore } from '@kuralle-agents/postgres-store';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const sessionStore = new PostgresSessionStore({ client: pool });

const runtime = createRuntime({
  agents: [agent],
  defaultAgentId: 'support',
  sessionStore,
});
```

## Run store

```ts
import { Pool } from 'pg';
import { createRuntime } from '@kuralle-agents/core';
import { PostgresRunStore, PostgresSessionStore } from '@kuralle-agents/postgres-store';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const sessionStore = new PostgresSessionStore({ client: pool });
const runStore = new PostgresRunStore({ client: pool });

const runtime = createRuntime({
  agents: [agent],
  defaultAgentId: 'support',
  sessionStore,
  runStore,
});
```

Tables: `kuralle_run_state` (PK `run_id`, index on `(status, kind)`) and `kuralle_run_steps` (PK `(run_id, index)`). `autoMigrate` defaults to `true`. Override `stateTableName` / `stepsTableName` for tests.

`recoverOrphanedRuns` and `startRunSweeper` read this store to find interrupted runs. Pass `onRecovered` to [send the recovered reply](https://agents.kuralle.com/guides/durable-execution#send-the-recovered-reply).

## Trace store

```ts
import { PostgresTraceStore } from '@kuralle-agents/postgres-store';

const traceStore = new PostgresTraceStore({ client: pool, retentionMs: 604_800_000 });
const runtime = createRuntime({
  agents: [agent],
  defaultAgentId: 'support',
  tracing: { store: traceStore },
});
```

Spans live in the separate `kuralle_trace_spans` table. Set `tableName` to override it.

## Session store options

- `tableName` (default: `'kuralle_sessions'`) — table to store sessions.
- `autoMigrate` (default: `true`) — create the table when the store is constructed. See [Start-up and migrations](#start-up-and-migrations).

## Long-term memory

Cross-session memory is configured on the **agent**, not the runtime. Extractors
decide what is worth keeping; `preload` puts the relevant parts back into the next
session's prompt.

```ts
import { defineAgent, createRuntime, factsExtractor } from '@kuralle-agents/core';
import { PostgresExtractedValueStore } from '@kuralle-agents/postgres-store';

const agent = defineAgent({
  id: 'support',
  model,
  instructions: 'Help the customer.',
  memory: {
    preload: { enabled: true, tokenBudget: 500 },
    extract: [factsExtractor()],
  },
});

const runtime = createRuntime({
  agents: [agent],
  defaultAgentId: 'support',
  extractedValueStore: new PostgresExtractedValueStore({ client: pool }),
});
```

Without `extractedValueStore`, the runtime keeps extracted values in memory and loses them on restart. `preload` reads every `user`-scoped extractor on the agent.

Pass a `userId` on every run — `runtime.run({ input, sessionId, userId })`. Memory is
owner-scoped, and a session without a `userId` gets no user-scoped memory at all rather
than sharing a pooled one.

## Working memory blocks

```ts
import { PostgresPersistentMemoryStore } from '@kuralle-agents/postgres-store';

const workingMemoryStore = new PostgresPersistentMemoryStore({ client: pool });

const runtime = createRuntime({
  agents: [agent],
  defaultAgentId: 'support',
  defaultWorkingMemoryStore: workingMemoryStore,
});
```

On Cloudflare Workers, connect the pool through [Hyperdrive](https://developers.cloudflare.com/hyperdrive/) rather than a direct TCP connection.

## Document search

This package does not include a vector store. To search documents in Postgres, write a small [retriever](https://agents.kuralle.com/guides/knowledge#connect-a-retriever) over your own table.

## Related

- [`@kuralle-agents/core`](https://www.npmjs.com/package/@kuralle-agents/core) — `SessionStore` interface and runtime.
