# @kuralle-agents/cf-agent

Run Kuralle agents on Cloudflare Workers using Durable Objects — CF owns persistence, WebSocket, and stream resumability; Kuralle owns agent orchestration.

## Install

```bash
npm install @kuralle-agents/cf-agent @kuralle-agents/core agents@^0.37.1 \
  @ai-sdk/openai@^4 ai@^7 zod@^4.1.8
```

`agents` is the Cloudflare Agents SDK. Replace `@ai-sdk/openai` with the provider for your model.

## What it does

`KuralleAgent` extends CF's `AIChatAgent`. Subclass it, implement two methods, and your Kuralle agent runs as a Durable Object with automatic SQLite persistence, multi-client sync, and resumable streaming.

**Key exports:**

- **`KuralleAgent`** (alias `CfChatAgent`) — abstract base class; extend and implement `getAgents()` and `getDefaultAgentId()`.
- **`BridgeSessionStore`** — bridges Kuralle `SessionStore` interface to CF's SQLite storage.
- **`OrchestrationStore`** — Durable Object KV for orchestration state.
- **`SqlPersistentMemoryStore`** — DO SQLite-backed `PersistentMemoryStore` for USER/MEMORY blocks.
- **`SqlRunStore`** — DO SQLite-backed `RunStore` for the run journal; wired in automatically.

## Streaming

`onChatMessage` returns the same `UIMessageStream` every other Kuralle runtime serves, via core's `harnessToUIMessageStream`. There is no Cloudflare-specific stream adapter and nothing to configure: a client typed against `KuralleUIMessage` matches a Durable Object exactly as it matches a Node deployment.

Kuralle events arrive as `data-kuralle-*` parts, split by whether they belong in history:

| Part | Persisted? | How to read it |
| --- | --- | --- |
| `data-kuralle-handoff`, `-interactive`, `-safety` | yes | `message.parts` |
| `data-kuralle-control`, `-custom` | no (`transient: true`) | the `onData` callback |

Transient parts are broadcast to connected clients in real time but never enter `message.parts` — reading them from message history yields nothing. The persisted parts carry a stable per-turn id (`handoff-0`, `safety-0`, …) so a recovered turn reconciles them in place instead of appending duplicates.

## Usage

```ts
import { KuralleAgent } from '@kuralle-agents/cf-agent';
import { defineAgent } from '@kuralle-agents/core';
import { createOpenAI } from '@ai-sdk/openai';
import { routeAgentRequest } from 'agents';

interface Env {
  OPENAI_API_KEY: string;
  SupportAgent: DurableObjectNamespace;
}

export class SupportAgent extends KuralleAgent<Env> {
  protected getAgents() {
    const openai = createOpenAI({ apiKey: this.env.OPENAI_API_KEY });
    return [
      defineAgent({
        id: 'support',
        instructions: 'You are a helpful support agent.',
        model: openai('gpt-6-luna'),
      }),
    ];
  }

  protected getDefaultAgentId() {
    return 'support';
  }
}

export default {
  async fetch(request: Request, env: Env) {
    return (await routeAgentRequest(request, env))
      ?? new Response('Not found', { status: 404 });
  },
} satisfies ExportedHandler<Env>;
```

Clients connect to `/agents/support-agent/{instance}`. Authenticate the caller and check that they may use that instance before you route the request.

Declare the Durable Object in `wrangler.toml`:

```toml
compatibility_flags = ["nodejs_compat"]

[[durable_objects.bindings]]
name = "SupportAgent"
class_name = "SupportAgent"

[[migrations]]
tag = "v1"
new_sqlite_classes = ["SupportAgent"]
```

## Working memory blocks

`KuralleAgent` wires `SqlPersistentMemoryStore` into `defaultWorkingMemoryStore` automatically via DO SQLite. Override in `getRuntimeConfig()` or disable by overriding `getWorkingMemoryStore()` to return `undefined`.

```ts
import { SqlPersistentMemoryStore } from '@kuralle-agents/cf-agent';

protected getRuntimeConfig() {
  return {
    defaultWorkingMemoryStore: new SqlPersistentMemoryStore(this.getSqlExecutor()),
  };
}
```

## Procedures, routing, and recovery

Use `procedures`, `routes`, and `agents` as you do on Node.js. `KuralleAgent` journals each run in `SqlRunStore` on the Durable Object's SQLite.

If the object restarts during a turn, Kuralle continues it when that is safe. When a tool call may already have run, it keeps the conversation and stops, so the call is not repeated. See [Recover an uncertain tool call](https://agents.kuralle.com/guides/durable-execution#recover-an-uncertain-tool-call). Call `startRunSweeper()` to check for interrupted runs on the object's alarm.

The sweeper saves the reply of each run it finishes to the chat and sends it to connected clients. To send replies through another channel too, override `onSweptReply`:

```ts
import type { RecoveredRunOutcome } from '@kuralle-agents/core';

protected override async onSweptReply(outcome: RecoveredRunOutcome) {
  await super.onSweptReply(outcome); // Keep the chat copy.
  await this.sendToCustomer(outcome.result.text);
}
```

The hook runs once per reply. If it throws, the error is logged and the reply is not produced again, so retry inside your sender. A run that cannot be recovered is logged and does not stop later sweeps.

## Turns from outside the chat

`getRuntime()` returns the runtime that answers the chat, for a turn that arrives another way, such as a phone call:

```ts
const runtime = await this.getRuntime();
await runtime.run({ sessionId: this.getDurableObjectId(), input });
```

The turn shares the chat's history, tools and turn lock. Ask for the runtime again before each turn, because a new deployment replaces it.

## Conversation ownership

Chat, scheduled wakes and resumed approvals share the Kuralle runtime configuration. The Durable Object supplies storage, alarms and client connections. Install matching versions of `agents` (>=0.37.0 and <1.0.0) and `@cloudflare/ai-chat` (0.13.x).

## Related

- [`@kuralle-agents/core`](https://www.npmjs.com/package/@kuralle-agents/core) — runtime and agent primitives.
- [`@kuralle-agents/hono-server`](https://www.npmjs.com/package/@kuralle-agents/hono-server) — HTTP/SSE router for Node.js or Bun.
- [Cloudflare Agents SDK](https://developers.cloudflare.com/agents/)

## Plain Durable Object host

Use `createDurableRuntime` when your own host already handles routing and transport. The example assumes the outer Worker authenticates each caller and routes a tenant and thread to one named Durable Object. The Durable Object ID supplies the session key. The [Workers integration test](vitest/workerd-parity.test.ts) exercises the same lifecycle boundary.

```ts
import { DurableObject } from 'cloudflare:workers';
import { Lifecycle } from 'agents/lifecycle';
import { createDurableRuntime, createSqlExecutor } from '@kuralle-agents/cf-agent';
import { support } from './support.js';

export class Thread extends DurableObject {
  readonly lifecycle = Lifecycle.install(this);
  private readonly thread = this.ctx.id.toString();
  private readonly runtime = createDurableRuntime(
    createSqlExecutor(this.ctx.storage.sql), this.thread,
    { agents: [support], defaultAgentId: support.id },
  );

  async onRequest(request: Request) {
    const runtime = await this.runtime;
    return runtime.run({
      sessionId: this.thread,
      input: await request.text(),
      idempotencyKey: request.headers.get('idempotency-key') ?? undefined,
      abortSignal: request.signal,
    }).toUIMessageStreamResponse({ sessionId: this.thread });
  }
}
```

This host uses the SQL journal for history. A chat deployment using `KuralleAgent` keeps AIChatAgent's history and socket resume. A bare host must register its own alarms, recovery callbacks or other capabilities with Cloudflare as needed. For a Node process use the same agent with `createRuntime` from core and provide persistent stores if sessions must survive process restarts.
