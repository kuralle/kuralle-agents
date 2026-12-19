# Sessions & State

Persist conversation history and per-agent state across restarts.

A `SessionStore` saves conversation history and agent state. Each `runtime.run()` call loads the session and saves progress as the turn runs, so a restarted process can continue from the last saved point.

## Default: MemoryStore

`createRuntime` defaults to an in-process `MemoryStore`. It's zero-config and suitable for development and short-lived processes:

```typescript
import { createRuntime } from '@kuralle-agents/core';

const runtime = createRuntime({
  agents: [agent],
  defaultAgentId: 'support',
  // sessionStore defaults to new MemoryStore()
});
```

Sessions live in memory and are lost on process restart.

## Redis

For persistent sessions, pass a `RedisSessionStore` from `@kuralle-agents/redis-store`:

```bash
npm install @kuralle-agents/redis-store redis
```

`redis-store.ts`:

```typescript
import { createRuntime, defineAgent } from '@kuralle-agents/core';
import { RedisSessionStore } from '@kuralle-agents/redis-store';
import { createClient } from 'redis';
import { openai } from '@ai-sdk/openai';

const client = createClient({ url: process.env.REDIS_URL });
await client.connect();

const agent = defineAgent({
  id: 'support',
  instructions: 'You are a helpful support agent.',
  model: openai('gpt-6-luna'),
});

const runtime = createRuntime({
  agents: [agent],
  defaultAgentId: 'support',
  sessionStore: new RedisSessionStore({ client }),
});
```

## Postgres

For Postgres-backed sessions, use `@kuralle-agents/postgres-store`:

```bash
npm install @kuralle-agents/postgres-store pg
```

```typescript
import { Pool } from 'pg';
import { createRuntime } from '@kuralle-agents/core';
import { PostgresSessionStore } from '@kuralle-agents/postgres-store';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const runtime = createRuntime({
  agents: [agent],
  defaultAgentId: 'support',
  sessionStore: new PostgresSessionStore({ client: pool }),
});
```

By default, `PostgresSessionStore` creates the sessions table on first use (`autoMigrate: true`).

## Session IDs

The runtime auto-assigns a session ID when none is provided. Pass `sessionId` back on subsequent turns to continue the same conversation:

```typescript
let sessionId: string | undefined;

async function chat(input: string) {
  const handle = runtime.run({ input, sessionId });
  for await (const part of handle.events) {
    if (part.type === 'done') sessionId = part.payload.sessionId;
  }
  await handle;
}
```

## Flow state

Flow state — active flow, current node, collected fields — lives on the durable run. With the default `SessionRunStore`, runs (state plus effect journal) persist inside the session under a `durableRuns` key, so when you swap session stores, flow state moves with the rest of the session automatically. A dedicated `runStore` on the harness config (e.g. `PostgresRunStore`) journals runs outside the session instead — see [Durable Execution](./durable-execution.md).

## Custom stores

The `SessionStore` interface is exported from `@kuralle-agents/core`. Implement it to back sessions with any storage system:

```typescript
import { StaleWriteError, type Session, type SessionStore } from '@kuralle-agents/core';

export class MapSessionStore implements SessionStore {
  private readonly rows = new Map<string, Session>();

  async get(id: string): Promise<Session | null> {
    const row = this.rows.get(id);
    return row ? structuredClone(row) : null;
  }

  async save(session: Session): Promise<Session> {
    const stored = this.rows.get(session.id)?.version ?? 0;
    const expected = session.version ?? 0;
    if (stored !== expected) throw new StaleWriteError(session.id, expected, stored);

    const committed = { ...structuredClone(session), version: stored + 1 };
    this.rows.set(session.id, committed);
    return structuredClone(committed);
  }

  async delete(id: string): Promise<void> {
    this.rows.delete(id);
  }

  async list(userId?: string): Promise<Session[]> {
    const rows = [...this.rows.values()];
    return structuredClone(userId ? rows.filter((row) => row.userId === userId) : rows);
  }
}
```

In a database, make the version check and the write one atomic operation. Return the saved session from `save` so Kuralle can make its next versioned write without reading the session again. Stores that return nothing still work.

> **Note**
>
> With more than one server process, use Redis or Postgres and send each session to one process at a time. Version checks protect saved state, but they do not stop two processes from calling the same remote service. See [Choose storage and route sessions](./durable-execution.md#choose-storage-and-route-sessions).
