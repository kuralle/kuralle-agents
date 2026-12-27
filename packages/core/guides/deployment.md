# Deployment

Serve Kuralle agents on Node.js, Bun, or Cloudflare Workers, and stream turns to web clients.

Kuralle agents run anywhere that runs Node.js, Bun, or Cloudflare Workers. The runtime has no external process dependencies — serve it with whatever HTTP framework you prefer.

To compile instructions, skills, references, workspace seeds, and code capabilities from a folder,
follow [File-authored Agents](./file-authored-agents.md).

If agent definitions live in an existing Postgres, Prisma, or Drizzle application—or the runtime is
on Cloudflare while Hono and Neon remain your backend—see [Agent Definitions in Your Database](./agent-definitions-database.md).

## Hono (Node.js or Bun)

`@kuralle-agents/hono-server` mounts a full set of endpoints onto a Hono app with one call.

```bash
npm install @kuralle-agents/hono-server @kuralle-agents/core @ai-sdk/openai@^4 ai@^7 zod@^4.1.8 \
  hono @hono/node-server @hono/node-ws
```

`server.ts`:

```typescript
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { createNodeWebSocket } from '@hono/node-ws';
import { createRuntime, defineAgent } from '@kuralle-agents/core';
import { createKuralleChatRouter } from '@kuralle-agents/hono-server';
import { openai } from '@ai-sdk/openai';

const agent = defineAgent({
  id: 'support',
  instructions: 'You are a helpful support agent.',
  model: openai('gpt-6-luna'),
});

const runtime = createRuntime({ agents: [agent], defaultAgentId: 'support' });

const app = new Hono();
const { upgradeWebSocket, injectWebSocket } = createNodeWebSocket({ app });
app.route('/', createKuralleChatRouter({ runtime, upgradeWebSocket }));

const server = serve({ fetch: app.fetch, port: 3000 });
injectWebSocket(server);
```

**Bun** doesn't need `@hono/node-server` or `createNodeWebSocket`. Use Bun's built-in WebSocket upgrade instead:

```typescript
import { upgradeWebSocket } from 'hono/bun';

const app = new Hono();
app.route('/', createKuralleChatRouter({ runtime, upgradeWebSocket }));

export default app;
```

## WhatsApp & messaging webhooks

To deploy a bot on WhatsApp / Instagram (rather than the web chat endpoints), mount `createMessagingRouter` from `engagement()` instead — it exposes the Meta webhook at `/{platform}/webhook`. A self-hostable reference that boots on Bun or Node with a real WhatsApp Cloud API number (bring your own token, no Embedded Signup) and an optional Redis `WindowStore`:

```bash
# bring-your-own number/token — set WHATSAPP_* env, then:
bun run packages/messaging-meta/examples/whatsapp-server/server.ts
# webhook: https://<host>/messaging/whatsapp/webhook
```

See `packages/messaging-meta/examples/whatsapp-server/README.md` and the [Engagement guide](./engagement.md).

## Endpoints

`createKuralleChatRouter` mounts these routes:

| Method | Path | Description |
|---|---|---|
| `POST` | `/api/chat` | Single-turn JSON response |
| `POST` | `/api/chat/sse` | AI SDK `UIMessageStream` (default, `useChat`-compatible). `?format=raw` for legacy `StreamPart` JSON-SSE |
| `POST` | `/api/chat/stream` | Chunked text stream |
| `POST` | `/api/chat/resume` | Deliver an approval or signal to a paused run. Streams `StreamPart` SSE |
| `GET` | `/agents/chat/:sessionId` | WebSocket chat endpoint |
| `GET` | `/ws/:sessionId` | WebSocket turn endpoint |
| `GET` | `/api/session/:id` | Fetch session |
| `DELETE` | `/api/session/:id` | Delete session |
| `GET` | `/api/sessions/:id/audit` | Read the audit log |
| `GET` | `/api/agent/:agentId` | Describe an agent |
| `GET` | `/health` | Health check |

These routes do not authenticate callers. Add your own middleware before you expose them.

The `/api/chat`, `/api/chat/sse`, and `/api/chat/stream` routes read an `Idempotency-Key` header. Send the same key when you retry a message. A message that was answered does not run again, and one that failed before its reply continues. See [Retry and correct user messages](./durable-execution.md#retry-and-correct-user-messages). If the client disconnects, the turn is cancelled.

## Cloudflare Workers

`@kuralle-agents/cf-agent` runs Kuralle agents on Cloudflare Workers with Durable Objects. Subclass `KuralleAgent`, implement two methods, and Cloudflare handles SQLite persistence, multi-client sync, and stream resumability.

```bash
npm install @kuralle-agents/cf-agent @kuralle-agents/core agents@^0.37.1 \
  @ai-sdk/openai@^4 ai@^7 zod@^4.1.8
```

```typescript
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
    return (await routeAgentRequest(request, env, { cors: true }))
      ?? new Response('Not found', { status: 404 });
  },
} satisfies ExportedHandler<Env>;
```

Declare the Durable Object in `wrangler.jsonc`:

```jsonc
{
  "main": "src/worker.ts",
  "compatibility_date": "2026-07-29",
  "compatibility_flags": ["nodejs_compat"],
  "durable_objects": {
    "bindings": [{ "name": "SupportAgent", "class_name": "SupportAgent" }]
  },
  "exports": {
    "SupportAgent": { "type": "durable-object", "storage": "sqlite" }
  }
}
```

Cloudflare recommends declarative `exports` for new Agent classes. If an existing Worker already has
a `migrations` history, preserve it and add sequential migrations instead of rewriting deployed
history.

The public native endpoint is `/agents/support-agent/{instance}`. One instance name resolves to one Durable Object and therefore one single-writer session boundary. Authenticate and authorize that instance name at your Worker boundary; do not accept an arbitrary tenant id merely because it matches the URL shape.

Procedures, tools, routing, and persistent [`SqlFileSystem`](./workspace.md#on-cloudflare-a-persistent-workspace-inside-a-cf-agent) work through this same `KuralleAgent` runtime.

### Run a turn from outside the chat

`getRuntime()` returns the runtime that answers the chat. Use it when a message arrives another way, such as a phone call or a webhook:

```typescript
export class SupportAgent extends KuralleAgent<Env> {
  // getAgents() and getDefaultAgentId() as above

  async answer(input: string) {
    const runtime = await this.getRuntime();
    const { text } = await runtime.run({ sessionId: this.getDurableObjectId(), input });
    return text;
  }
}
```

The turn shares the chat's history, tools, and turn lock, so a call and a chat never answer at the same time. Do not build a second runtime on the same storage, because it does not share that lock. Ask for the runtime again before each turn: a new deployment replaces it.

The model sees these turns, but they are not added to the message list that chat clients show. For a voice agent on Workers, see [Syrinx](https://github.com/kuralle/syrinx).

### Use your own Durable Object

Use `createDurableRuntime` when your Durable Object already handles routing and connections, and you only need the Kuralle runtime on its SQLite storage:

```typescript
import { DurableObject } from 'cloudflare:workers';
import { Lifecycle } from 'agents/lifecycle';
import { createDurableRuntime, createSqlExecutor } from '@kuralle-agents/cf-agent';
import { support } from './support.js';

export class Thread extends DurableObject {
  readonly lifecycle = Lifecycle.install(this);
  private readonly thread = this.ctx.id.toString();
  private readonly runtime = createDurableRuntime(
    createSqlExecutor(this.ctx.storage.sql),
    this.thread,
    { agents: [support], defaultAgentId: support.id },
  );

  async onRequest(request: Request) {
    const runtime = await this.runtime;
    const handle = runtime.run({
      sessionId: this.thread,
      input: await request.text(),
      idempotencyKey: request.headers.get('idempotency-key') ?? undefined,
      abortSignal: request.signal,
    });
    return handle.toUIMessageStreamResponse({ sessionId: this.thread });
  }
}
```

Your outer Worker must authenticate the caller and route each tenant and thread to one object. You also register any alarms and recovery callbacks yourself. `KuralleAgent` does that for you, along with chat history and reconnecting sockets.

## Drive a deployed agent from the CLI

Save the deployment once, then read memory, print history, or cancel a turn from the terminal:

```bash
# Next.js, Hono, or a Worker exposing POST /api/chat
kuralle connect https://my-agent.example.com

# Native Cloudflare Agents WebSocket protocol
kuralle connect https://my-agent.workers.dev \
  --transport cloudflare \
  --agent-name support-agent

kuralle history --session customer-42 --token "$TOKEN"
```

The hosted runtime owns credentials, state, tools, and workspaces. The CLI saves the server and transport, never the token. See the [Agent CLI guide](./cli-agent.md#connect-hosted-commands). To send messages to a deployment, use its HTTP routes or `@kuralle-agents/client`.

## The deployment thread route

`POST /v1/agents/:agentEntityId/threads/:threadId/messages` serves an AI SDK
`UIMessageStream` by default — the same wire every Kuralle runtime speaks — so
`useChat` reads the stream with no bridge code. The route accepts one `message`
string, so map the request body:

```ts
const key = useRef('');
const transport = useMemo(() => new DefaultChatTransport<KuralleUIMessage>({
  api: `/v1/agents/${agentId}/threads/${threadId}/messages`,
  headers: () => ({ authorization: `Bearer ${token}`, 'idempotency-key': key.current }),
  // The route takes `{ message }`, not useChat's message array.
  prepareSendMessagesRequest: ({ messages }) => ({
    body: { message: messages.at(-1)?.parts.filter(isTextUIPart).map((p) => p.text).join('') ?? '' },
  }),
}), [agentId, threadId, token]);
const { messages, sendMessage } = useChat<KuralleUIMessage>({ id: threadId, transport });

const send = (text: string) => {
  key.current = crypto.randomUUID(); // one key per send; reuse it when you retry that send
  return sendMessage({ text });
};
```

Import `DefaultChatTransport` and `isTextUIPart` from `ai`, and `useMemo` and `useRef` from `react`.

The wire is negotiated, not sniffed — a client parses the format it asked for:

| Query | Wire | For |
|-------|------|-----|
| *(none)* | AI SDK `UIMessageStream` | browsers, `useChat` |
| `?format=events` | `LoggedEvent` NDJSON, the encoding `/events` serves | `@kuralle-agents/client` and the CLI |
| `?format=raw` | named-event `StreamPart` SSE | pre-0.24 non-browser consumers |

`?format=events` carries the session log's envelope — `index`, `eventId` and `at`
assigned by `SessionEventLog`. That is what lets a client merge a live turn with a
later `/snapshot` without seeing each event twice, and what makes a trace show the
server's own durations rather than the client's receive times. A `UIMessage` stream
has no room for any of it, which is why the two wires exist rather than one.

It requires an event log. A deployment configured without one answers `503` to
`?format=events`, before a turn starts.

## Resume a paused run

A run that pauses for an approval or a signal continues when you deliver the decision. Take `requestId` and `name` from the `paused` event.

With `createKuralleChatRouter`, post to `/api/chat/resume`:

```bash
curl -N -X POST 'http://localhost:3000/api/chat/resume' \
  -H 'Content-Type: application/json' \
  -d '{"sessionId":"customer-42","signal":{"signalId":"sig-1","requestId":"req-1","name":"__approval","decision":"approve"}}'
```

Pass `resolveSignalActor` to the router so the audit log records who decided. Without it, decisions are attributed to the service as `hono-resume`:

```typescript
app.route('/', createKuralleChatRouter({
  runtime,
  resolveSignalActor: async (c) => {
    const user = await requireUser(c); // Your authentication.
    return { id: user.id, type: 'user' };
  },
}));
```

On a deployment thread, post to the thread that paused:

```bash
curl -N -X POST \
  'https://my-agent.example.com/v1/agents/support/threads/thread-42/resume?format=events' \
  -H "Authorization: Bearer $KURALLE_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"signal":{"signalId":"sig-1","requestId":"req-1","name":"__approval","decision":"approve"}}'
```

It answers the same three wires as `/messages`. The actor is taken from the
credential and never from the body: a client that could name its own actor could
approve as anyone.

`@kuralle-agents/client` calls this for you — `session.respond([...])`.

> **Transient parts never reach `message.parts`**
>
> `data-kuralle-control` and `-custom` are written with
> `transient: true`, so they arrive via `useChat({ onData })` and are dropped from
> message history. Reading them off `message.parts` produces a panel that renders
> nothing. The persistent parts — `-handoff`, `-interactive`, and `-safety` — do stay in `message.parts`.

## HTTP streaming

### Web (`useChat`, default)

`POST /api/chat/sse` returns a native AI SDK `UIMessageStream`. A React client uses `useChat` with no bridge:

```tsx
import { useChat } from '@ai-sdk/react';
import { DefaultChatTransport } from 'ai';
import type { KuralleUIMessage } from '@kuralle-agents/core';

const transport = new DefaultChatTransport<KuralleUIMessage>({ api: '/api/chat/sse' });

export function useSupportChat(sessionId: string) {
  return useChat<KuralleUIMessage>({ id: sessionId, transport });
}
```

Kuralle handoff, safety, and interactive events arrive as `data-kuralle-*` parts — read persistent parts from `message.parts` and transient ones from `useChat({ onData })`. The [Quickstart](./quickstart.md#web-ui-with-usechat) lists each part. The server uses the chat `id` as the session id.

### Proxies and buffering

The runtime sets `Cache-Control: no-cache, no-transform`, `Content-Encoding: identity` and
`X-Accel-Buffering: no` on every streamed turn. Leave them alone — they are what stops an
intermediary collecting the whole turn and delivering it in one frame.

This is worth knowing about because the failure looks like a slow model rather than a broken proxy:
the server streams correctly, the client shows a spinner for the entire turn, and then everything
appears at once. It is also easy to mis-diagnose. A plain `curl` sends no `Accept-Encoding`, so it
measures a healthy stream while a browser — which always negotiates encoding — sees nothing until
the end. If you are checking whether streaming works, use `curl --compressed`, or measure in the
browser.

A Next.js `rewrites()` proxy in front of the server is the common case that trips this.

### Raw JSON-SSE (`?format=raw`)

Clients that read `StreamPart` JSON, such as scripts and custom transports, append `?format=raw`:

```bash
curl -N -X POST 'http://localhost:3000/api/chat/sse?format=raw' \
  -H 'Content-Type: application/json' \
  -d '{"message":"hello"}'
```

Or use `createKuralleSseChatRouter` for a router that always emits raw JSON-SSE.

### Direct `TurnHandle` piping

Without `createKuralleChatRouter`, return a native stream for web clients:

```typescript
app.post('/chat', async (c) => {
  const { input, sessionId } = await c.req.json();
  const handle = runtime.run({
    input,
    sessionId,
    idempotencyKey: c.req.header('idempotency-key'),
    abortSignal: c.req.raw.signal,
  });
  return handle.toUIMessageStreamResponse({ sessionId });
});
```

For raw `StreamPart` JSON-SSE (curl, custom transports):

```typescript
return new Response(handle.toResponseStream('sse'), {
  headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
});
```

`createKuralleChatRouter` wires the native default on `/api/chat/sse` and also mounts sessions, WebSocket, and the full endpoint set.

> **Note**
>
> In production, use a durable `SessionStore` and send each session to one process at a time. See [Choose storage and route sessions](./durable-execution.md#choose-storage-and-route-sessions).

## Start several replicas on Postgres

The Postgres stores create their tables when you construct them. Wait for them before you accept traffic, so a wrong connection string or a missing permission stops the start:

```typescript
import { awaitStoresReady, PostgresRunStore, PostgresSessionStore } from '@kuralle-agents/postgres-store';

const sessionStore = new PostgresSessionStore({ client: pool });
const runStore = new PostgresRunStore({ client: pool });

await awaitStoresReady(sessionStore, runStore);
```

Replicas can start at the same time. With a `pg.Pool`, each store creates its tables in one transaction under an advisory lock, so the others wait. With a single `pg.Client`, a store that loses the race tries again.

If your database role cannot create tables, set `autoMigrate: false` and create them in your own migration.

## Write your own adapter

An adapter connects a Kuralle runtime to something else, such as a web server, a messaging channel, or a voice engine. Type it with the `Runtime` methods it calls:

```typescript
import type { Runtime } from '@kuralle-agents/core';

export function connect(runtime: Pick<Runtime, 'run' | 'getRunStore' | 'correctTurn'>) {
  // ...
}
```

TypeScript then reports a changed method when you upgrade, and a test can pass an object with only those methods.

Adapters can rely on `run`, `stream`, `getSession`, `getSessionStore`, `getRunStore`, `getRun`, `getConversationLength`, `correctTurn`, `appendHistory`, `deleteSession`, `abortSession`, and `replayAuditLog`. A change that breaks one of them is listed under "Upgrading" in the changelog. Other methods of `Runtime` can change in any release.

## Production references

- [Pharmacy Workspace Agent](https://github.com/kuralle/kuralle-agents/tree/main/apps/examples/pharmacy-rx-agent) — the same application on Next.js/Vercel and a `KuralleAgent` Durable Object, with hosted CLI access.
- [Postgres Hacker Starter](https://github.com/kuralle/kuralle-agents/tree/main/apps/examples/postgres-hacker-starter) — Next.js/Hono, signed identity, Postgres sessions and memory, pgvector retrieval, and approvals.
- [Examples](https://agents.kuralle.com/examples/) — every runnable production system and deployment lab.
