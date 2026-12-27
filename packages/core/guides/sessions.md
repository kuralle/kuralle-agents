# Sessions & State

Save conversation history and procedure state with the memory, Postgres, or Durable Object session stores, or your own.

A `SessionStore` saves conversation history and agent state. Each `runtime.run()` call loads the session and saves progress as the turn runs, so a restarted process can continue from the last saved point.

| Store | Package | Use it for |
|---|---|---|
| `MemoryStore` | `@kuralle-agents/core` | Development and tests. The default. |
| `PostgresSessionStore` | `@kuralle-agents/postgres-store` | Node.js and Bun in production |
| `BridgeSessionStore` | `@kuralle-agents/cf-agent` | Cloudflare Durable Objects. `KuralleAgent` sets it up for you. |
| Your own | — | Any other database. See [Custom stores](#custom-stores). |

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

## Procedure state

The values a [Guarded Procedure](./procedures.md) collects belong to the conversation's run. By default the run, including its journal, is saved inside the session. Changing the session store therefore moves everything together.

To keep the run and journal in their own tables, set `runStore` on `createRuntime`, for example to `PostgresRunStore`. See [Durable Execution](./durable-execution.md#choose-storage-and-route-sessions).

## When the user got less than the agent wrote

Kuralle saves the whole reply. Sometimes the user gets only part of it: a caller speaks over the agent, or a person closes the chat halfway. Without a correction, the model then believes it said things that nobody heard. Name the turn when you start it, and tell the runtime what arrived:

```typescript
await runtime.run({ sessionId, input, turnId: 'turn-7' });

await runtime.correctTurn(sessionId, 'turn-7', {
  received: ['We open at nine'],
  cutShort: true,
});
```

| Field | Meaning |
|---|---|
| `received` | What the assistant said since the turn opened, one entry per message. Include lines that your application said itself. Use `[]` when nothing arrived. |
| `cutShort` | The reply stopped before its end. |
| `withdrawInput` | The user took their message back, for example because it was only the start of a longer one. An action that this message confirmed, and that still waits for approval, no longer runs. |

- Finished tool calls stay in the conversation, so the agent does not repeat them.
- With `cutShort`, or when nothing arrived, a read-back in that reply does not count. An action with [`requiresConfirmation`](./procedures.md#require-confirmation) then needs a new one.
- Call it when the turn is over. If the turn is still closing, the call waits for it.
- Only the newest turn can be corrected. The result is `false`, and nothing changes, when another turn followed or when this one never started.
- You can repeat the call, and the last words win. A read-back that you once reported as cut short stays uncounted, so the agent reads it back again.

To add messages that were exchanged outside a turn, such as a greeting that your application spoke, use `appendHistory`. It does not run the model:

```typescript
await runtime.appendHistory(sessionId, [
  { role: 'assistant', content: 'Hello, you have reached the clinic.' },
]);
```

Pass a `turnId` as the third argument if you may need to correct these messages later. The conversation must exist for both methods; otherwise they throw `RunNotFoundError`. To start a conversation with a history, pass `seedMessages` to `runtime.run`.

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
> With more than one server process, use Postgres or another shared store, and send each session to one process at a time. Version checks protect saved state, but they do not stop two processes from calling the same remote service. See [Choose storage and route sessions](./durable-execution.md#choose-storage-and-route-sessions).
