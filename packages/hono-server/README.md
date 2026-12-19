# @kuralle-agents/hono-server

Hono router that exposes a Kuralle `Runtime` over HTTP, SSE, and WebSocket.

## Install

```bash
npm install @kuralle-agents/hono-server @kuralle-agents/core ai@^7 zod@^4.1.8
```

Install the matching version of `@kuralle-agents/core` with AI SDK 7 and Zod 4.1.8 or later in the 4.x series.

## What it does

`createKuralleChatRouter` mounts a complete set of endpoints onto a Hono app — HTTP chat, SSE streaming, WebSocket widget, session management, audit, CSAT, and a manual compression trigger — wired to any `RuntimeLike` instance.

`POST /api/chat/sse` returns an AI SDK `UIMessageStream`, so a `useChat` client can read it directly. For raw `StreamPart` JSON-SSE, add `?format=raw`.

**Key exports:**

- **`createKuralleChatRouter`** — full router: chat, SSE (native default), WebSocket, session, outcome, audit endpoints.
- **`createStoredFlowsRouter`** — `GET/POST/DELETE /api/stored/flows` catalog, Policy-gated (`stored-flows:read` / `stored-flows:write`). Default-allow when no policy is passed (authless dev-router posture).
- **`createKuralleSseChatRouter`** — raw JSON-SSE only (explicit legacy wire).
- **`createOpenAICompatRouter`** — OpenAI-compatible `/v1/chat/completions` endpoint.
- **`createKuralleRouter`** — standalone router for flow-manager instances.
- **`shouldEmit`** — the stream event *audience* filter: decides which channel a consumer may see, keyed on `PART_CHANNEL[part.type]` so a part cannot lie about its own channel. The *safety* half moved to `sanitizePart` in `@kuralle-agents/core`, because the durable event log has to sanitise on write and core cannot import this package.

## Web client (`useChat`, no bridge)

```tsx
'use client';

import { useChat } from '@ai-sdk/react';
import { DefaultChatTransport } from 'ai';
import type { KuralleUIMessage } from '@kuralle-agents/core';

const transport = new DefaultChatTransport<KuralleUIMessage>({ api: '/api/chat/sse' });

export function Chat() {
  const { messages, sendMessage } = useChat<KuralleUIMessage>({
    transport,
    onData: (part) => {
      // transient telemetry (node/flow/control) — not persisted to message.parts
      if (part.type === 'data-kuralle-node') {
        console.log('node:', part.data);
      }
    },
  });

  return (
    <div>
      {messages.map((m) => (
        <div key={m.id}>
          {m.parts.map((part, i) => {
            if (part.type === 'text') return <span key={i}>{part.text}</span>;
            if (part.type === 'data-kuralle-safety') {
              return <div key={i}>Blocked: {part.data.userFacingMessage}</div>;
            }
            if (part.type === 'data-kuralle-interactive') {
              return (
                <div key={i}>
                  {part.data.options.map((o) => (
                    <button key={o.id} onClick={() => sendMessage({ text: o.label })}>
                      {o.label}
                    </button>
                  ))}
                </div>
              );
            }
            return null;
          })}
        </div>
      ))}
    </div>
  );
}
```

Server:

```ts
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

HTTP, native UI-message SSE, raw SSE, WebSocket, OpenAI-compatible requests and resume share the runtime’s conversation loop.

`POST /api/chat/sse` accepts `useChat`-shaped bodies (`{ messages: UIMessage[] }`) and returns a native `UIMessageStream`. No `StreamPart` → `UIMessageChunk` bridge required.

## Raw JSON-SSE (`?format=raw`)

Clients that read `StreamPart` JSON, such as scripts and custom transports, append `?format=raw`:

```bash
curl -N -X POST 'http://localhost:3000/api/chat/sse?format=raw' \
  -H 'Content-Type: application/json' \
  -d '{"message":"hello","sessionId":"demo"}'
```

Or use `createKuralleSseChatRouter` for a router that always emits raw JSON-SSE on `/api/chat/sse`.

## Endpoints (`createKuralleChatRouter`)

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/chat` | Single-turn JSON response |
| `POST` | `/api/chat/sse` | **Default:** AI SDK `UIMessageStream` (`useChat`). **`?format=raw`:** legacy `StreamPart` JSON-SSE |
| `POST` | `/api/chat/stream` | Chunked plain-text stream |
| `POST` | `/api/chat/resume` | Deliver an approval or signal to a paused run. Streams `StreamPart` SSE |
| `GET`  | `/agents/chat/:sessionId` | WebSocket widget endpoint |
| `GET`  | `/ws/:sessionId` | WebSocket turn endpoint |
| `GET`  | `/api/session/:id` | Fetch session |
| `DELETE` | `/api/session/:id` | Delete session |
| `POST`, `GET` | `/api/sessions/:id/outcome` | Set or read the conversation outcome |
| `GET`  | `/api/sessions/:id/audit` | Read the audit log |
| `POST` | `/api/sessions/:id/csat` | Record CSAT score (1–5) |
| `POST` | `/api/session/:id/compress` | Trigger manual compaction |
| `GET`  | `/health` | Health check |

The three chat routes read an `Idempotency-Key` header, so a retried message does not run twice. If the client disconnects, the turn is cancelled. Pass `resolveSignalActor` to record who approved a `/api/chat/resume` decision; the body cannot name the actor.

## Endpoints (`createDeploymentRouter`)

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/v1/agents/:agent/threads/:thread/messages` | Start a turn. **Default:** AI SDK `UIMessageStream`. **`?format=events`:** `LoggedEvent` NDJSON. **`?format=raw`:** `StreamPart` SSE |
| `POST` | `/v1/agents/:agent/threads/:thread/resume` | Deliver a signal or approval into a paused turn; same three wires |
| `GET`  | `/v1/agents/:agent/sessions/:session/events` | Session event log from `?from=`; `?follow=false` for the backlog alone |
| `GET`  | `/v1/agents/:agent/sessions/:session/snapshot` | Session tail plus cursor |
| `POST` | `/v1/agents/:agent/sessions/:session/cancel` | Abort the active turn |
| `GET`  | `/v1/agents/:agent/users/:user/memory` | Working and extracted memory |

`?format=events` needs an event log; without one the route answers `503` before
starting a turn. It is the wire `@kuralle-agents/client` speaks, because only it
carries the log's `index`, `eventId` and `at` — a `UIMessage` stream has nowhere
to put them, and a client that invents them cannot merge a turn with `/snapshot`.

## Stored flows (`createStoredFlowsRouter`)

Mounts a catalog of dynamic `FlowDefinition`s next to the chat router:

```ts
import { createStoredFlowsRouter } from '@kuralle-agents/hono-server';

app.route('/', createStoredFlowsRouter({ runtime, store, agentId: 'support', storedFlowsPolicy }));
```

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/stored/flows` | List stored versions (filterable) |
| `GET` | `/api/stored/flows/:name` | Active version + version history |
| `POST` | `/api/stored/flows` | Validate, version, and register (`definition`, optional `dependencies`, `replace`, `authorId`) |
| `DELETE` | `/api/stored/flows/:name` | Archive the name and drop it from the live catalog |

`store` is any `FlowDefinitionsStore` (Memory, Postgres, Redis). An invalid definition returns **422** with `FlowValidationIssue[]`, each carrying suggested repair actions. Policy decisions are requested as `stored-flows:read` / `stored-flows:write`; omitting `storedFlowsPolicy` is default-allow (the router's authless dev posture — production hosts must pass a Policy), and `ask` is treated as deny (403).

`examples/e2e-kill-resume/` runs a durable flow run over this stack, kills the server mid-flow, and proves the run resumes from its Postgres journal without re-executing effects. See the [dynamic flows guide](https://agents.kuralle.com/guides/dynamic-flows).

## Widget welcome mode

Control first-turn behavior on WebSocket connect:

```ts
createKuralleChatRouter({
  runtime,
  upgradeWebSocket,
  widgetWelcomeMode: 'static',
  widgetWelcomeMessage: "Hello, how can I help you today?",
});
```

Modes: `'off'` (no welcome), `'static'` (send message directly), `'model'` (generate via runtime).

## Stream filter

```ts
createKuralleChatRouter({
  runtime,
  streamFilter: 'safe',   // default — user-facing events only
  // streamFilter: 'all', // full stream for dev tooling / Studio
});
```

Applies to raw JSON-SSE (`?format=raw`) and WebSocket paths. The native `UIMessageStream` default passes through the adapter unfiltered.

## Related

- [`@kuralle-agents/core`](https://www.npmjs.com/package/@kuralle-agents/core) — runtime, `harnessToUIMessageStream`, `KuralleUIMessage`.
- [`@kuralle-agents/cf-agent`](https://www.npmjs.com/package/@kuralle-agents/cf-agent) — Cloudflare Workers variant.
