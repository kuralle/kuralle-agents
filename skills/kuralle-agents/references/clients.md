# Clients: web UIs, streaming, and widgets

No guide owns this topic yet. The endpoint set and the streaming contract live in
[deployment](https://agents.kuralle.com/guides/deployment), uploads in
[multimodal](https://agents.kuralle.com/guides/multimodal), and the widget in the
`@kuralle-agents/widget` README. This page collects what a client author needs.

## The wire is the AI SDK's, not a Kuralle one

Since 0.5.0 the default response is a native AI SDK `UIMessageStream`. A React
client uses `useChat` with no bridge code — do not write a `StreamPart` →
`UIMessageChunk` adapter, and delete one if you find it.

```tsx
'use client';
import { useChat } from '@ai-sdk/react';
import { DefaultChatTransport } from 'ai';
import type { KuralleUIMessage } from '@kuralle-agents/core';

const transport = new DefaultChatTransport({ api: '/api/chat/sse' });
const { messages, sendMessage } = useChat<KuralleUIMessage>({ transport });
```

Type the hook with `KuralleUIMessage`. Without it the `data-kuralle-*` parts are
untyped and the compiler cannot tell you which ones exist.

## Endpoints

`createKuralleChatRouter` from `@kuralle-agents/hono-server` mounts:

| Method | Path | Returns |
|---|---|---|
| `POST` | `/api/chat` | Single-turn JSON |
| `POST` | `/api/chat/sse` | AI SDK `UIMessageStream` — point `useChat` here with `DefaultChatTransport` |
| `POST` | `/api/chat/stream` | Chunked text |
| `GET` | `/agents/chat/:sessionId` | WebSocket, widget endpoint |
| `GET` | `/ws/:sessionId` | WebSocket, turn endpoint |
| `GET` | `/api/session/:id` | Fetch session |
| `DELETE` | `/api/session/:id` | Delete session |
| `GET` | `/health` | Health check |

A deployment serves threads at
`POST /v1/agents/:agentEntityId/threads/:threadId/messages`, the same wire:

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

The wire is negotiated, never sniffed — parse the format you asked for:

| Query | Wire | For |
|-------|------|-----|
| *(none)* | AI SDK `UIMessageStream` | browsers, `useChat` |
| `?format=events` | `LoggedEvent` NDJSON | `@kuralle-agents/client`; deployment thread routes only |
| `?format=raw` | named-event `StreamPart` JSON-SSE | CLIs, webhooks, custom transports |

`?format=events` carries the envelope `SessionEventLog` assigned — `index`,
`eventId`, `at` — so a live turn merges with a later `/snapshot` without showing
each event twice, and durations are the server's rather than the client's receive
times. A `UIMessage` stream has nowhere to put any of it. It needs an event log;
a deployment without one answers `503`, before the turn starts. Added in 0.24.0,
so a client and its deployment must be on the same version.

Use `createKuralleSseChatRouter` for a router that always emits raw JSON-SSE.

Without the router, pipe a `TurnHandle` directly:

```typescript
app.post('/chat', async (c) => {
  const { input, sessionId } = await c.req.json();
  const handle = runtime.run({ input, sessionId });
  return handle.toUIMessageStreamResponse({ sessionId });
});
```

## Transient and persistent parts are read differently

This is the mistake that produces a panel rendering nothing. Kuralle
orchestration events arrive as typed `data-kuralle-*` parts, and they do not all
reach message history.

| Part | Where to read it |
|---|---|
| `data-kuralle-node`, `-flow`, `-control`, `-custom` | **Transient.** `useChat({ onData })` only. Dropped from `message.parts`. |
| `data-kuralle-interactive`, `-safety`, `-handoff`, `-outcome` | **Persistent.** Stays in `message.parts`. |

Transient parts are written with `transient: true`. Reading flow telemetry off
`message.parts` compiles, runs, and shows an empty panel forever.

```tsx
const transport = useMemo(() => new DefaultChatTransport<KuralleUIMessage>({ api: '/api/chat/sse' }), []);

useChat<KuralleUIMessage>({
  transport,
  onData: (part) => {
    if (part.type === 'data-kuralle-flow') setFlowState(part.data);
  },
});
```

## What each part carries, and how to draw it

The plumbing above gets parts to the client. This is what is inside them.
Shapes are `KuralleDataParts` in `packages/core/src/ai-sdk/uiMessageStream.ts`.

| Part | Payload | Draw it as |
|---|---|---|
| `data-kuralle-interactive` | `{ nodeId, prompt, options: ChoiceOption[] }` | Buttons or a list under the message |
| `data-kuralle-safety` | `{ kind, moderator?, rationale, userFacingMessage? }` | A blocked-message notice |
| `data-kuralle-handoff` | `{ targetAgent, reason? }` | A quiet "now talking to X" marker, or nothing |
| `data-kuralle-outcome` | `{ outcome }` | Resolution state, CSAT prompt |
| `data-kuralle-control` | `{ event: 'interrupted' \| 'paused', reason?, waitingFor?, interrupt? }` | An approval prompt — see below |
| `data-kuralle-node` | `{ event: 'enter' \| 'exit', node }` | Progress, transient |
| `data-kuralle-flow` | `{ event: 'enter' \| 'transition' \| 'end', flow?, from?, to?, reason? }` | Progress, transient |
| `data-kuralle-custom` | `{ name, data }` | Whatever you emitted it for. Transient. |

### Never render `safety.rationale`

`rationale` is the moderator's internal explanation of why a message was
blocked. `userFacingMessage` is the text written to be read by the person. A UI
that renders `rationale` because it is always present, while
`userFacingMessage` is optional, leaks moderation reasoning to the user it was
written about. Fall back to your own copy, not to `rationale`.

### Interactive choices

```tsx
const choice = message.parts.find((p) => p.type === 'data-kuralle-interactive');
// choice.data.options: { id, label, description?, url?, flow? }[]
```

Send the selection back as `RunOptions.selection` — `{ id }` for a button, or
`{ formData }` for a submitted form. The `id` becomes the routing input, so the
agent sees the choice the user made rather than a paraphrase of it. An option
carrying `url` is a link, not a reply.

### Human-in-the-loop approval

A tool with `needsApproval: true`, or a policy returning `ask`, pauses the run
and emits `data-kuralle-control` with an `interrupt`.

`data-kuralle-control` is **transient**, so the approval prompt arrives through
`onData` and never appears in `message.parts`. Hold it in your own state:

```tsx
const [pending, setPending] = useState<HitlInterrupt | null>(null);

useChat<KuralleUIMessage>({
  transport, // the DefaultChatTransport from the example above
  onData: (part) => {
    if (part.type === 'data-kuralle-control' && part.data.interrupt) {
      setPending(part.data.interrupt);
    }
  },
});
```

A UI that looks for the interrupt in message history renders no approval prompt
at all, and the run stays paused with nothing on screen explaining why. The same
applies after a reload: message history will not contain the pending approval,
so recover it from session state rather than from `messages`.

The interrupt shape:

```typescript
interface HitlInterrupt {
  requestId: string;
  kind: 'approval' | 'signal';
  signalName: string;
  operation?: { toolCallId: string; toolName: string; args: unknown; argsHash: string };
  display: { title: string; description?: string };
  responseSchema: Record<string, unknown>;
  deadline: number | null;
  allowedDecisions: Array<'approve' | 'deny'>;
}
```

Render `display.title` and `display.description` — they are written for a
person; `operation.args` is the raw call and is for a debug view at most. Offer
only the buttons in `allowedDecisions`, and respect `deadline` (epoch ms, or
`null` for none).

Resume on the route that matches the server you are talking to. **A deployment
does not serve `/api/chat/resume`** — posting an approval there answers 404:

| Server | Route | Body |
|--------|-------|------|
| single-process chat (`createKuralleChatRouter`) | `POST /api/chat/resume` | `sessionId` + `signal` |
| deployment (`createDeploymentRouter`) | `POST /v1/agents/:agent/threads/:thread/resume` | `signal` only — the thread is in the path |

`@kuralle-agents/client` picks the right one: `session.respond([...])`.

```jsonc
{
  "sessionId": "…",       // chat server only; a deployment takes it from the path
  "signal": {
    "signalId": "…",
    "requestId": "…",      // from the interrupt
    "name": "…",           // interrupt.signalName
    "decision": "approve", // or "deny"
    "reason": "optional",
    "payload": {}          // must satisfy interrupt.responseSchema
  }
}
```

The response streams the resumed turn, so read it to the end. A deployment
returns the AI SDK `UIMessageStream`. The chat server's `/api/chat/resume`
returns raw named-event `StreamPart` SSE, which `useChat` cannot parse.

**The approver identity is not yours to send.** The chat server resolves the
actor through `resolveSignalActor` and a deployment takes it from the
credential; both deliberately ignore anything in the body — a client that names
its own actor can approve as anyone. Do not add an `actor` field expecting it to
be honoured.

### Parts reconcile on `(type, id)`

Only relevant if you write your own transport rather than using `useChat`. Data
part ids are per-type ordinals within a turn (`kuralle-safety-0`,
`kuralle-safety-1`), not random. A client updates a part in place when both
`type` and `id` match and appends when they do not.

Random ids therefore mean "always append", and a turn that gets re-emitted into
an existing message — Cloudflare's chat recovery re-runs `onChatMessage` — then
duplicates every handoff, safety block, and outcome it had already recorded.

### `text-cancel` does not reach a `useChat` client

When a gate retracts a partial message, the raw `StreamPart` stream emits
`text-cancel`. The `UIMessageStream` path maps it to `text-end`, so a `useChat`
client sees the text simply stop and the partial message stays on screen. If
retraction matters to your UI, consume the raw stream (`?format=raw`) and handle
`text-cancel` yourself.

## Uploads

Send the shape `useChat` already produces — a text part plus one `file` part per
attachment. `createKuralleChatRouter` maps inbound `UIMessage` parts to
`UserInputContent` for you: text-only collapses to a plain string, file parts
become `FilePart`s pointing at the upload URL.

```tsx
sendMessage({
  role: 'user',
  parts: [
    { type: 'text', text: 'Read this prescription' },
    { type: 'file', url: blobUrl, mediaType: 'image/png', filename: 'rx.png' },
  ],
});
```

Upload the file wherever you like — Vercel Blob, S3, R2 — and pass its URL. No
bridge, no custom parsing. See
[multimodal](https://agents.kuralle.com/guides/multimodal).

## Streaming through a proxy

`handle.toUIMessageStreamResponse()`, the default `/api/chat/sse` response, sets
`Cache-Control: no-cache, no-transform`, `Content-Encoding: identity`, and
`X-Accel-Buffering: no`. Leave them alone. They stop an intermediary buffering
the whole turn and delivering it in one frame.

`?format=raw`, `/api/chat/resume`, and the deployment route's default stream do
not set all three. Add them yourself behind a proxy that compresses.

Know this failure by sight, because it looks like a slow model rather than a
broken proxy: the server streams correctly, the client spins for the whole turn,
then everything appears at once. A Next.js `rewrites()` proxy in front of the
server is the common cause.

It is also easy to mis-diagnose. Plain `curl` sends no `Accept-Encoding`, so it
measures a healthy stream while a browser — which always negotiates encoding —
sees nothing until the end. Check with `curl --compressed`, or measure in the
browser.

## Session continuity

With `useChat`, set a stable chat `id`. The server uses it as the session id and
returns it in `message.metadata.sessionId`. On the raw stream, save
`payload.sessionId` from the `done` event and pass it back on the next turn. The
default `MemoryStore` is in-process; swap it for Redis or Postgres before a
second replica exists. See
[sessions](https://agents.kuralle.com/guides/sessions).

## Embeddable widget

`@kuralle-agents/widget` registers a `<kuralle-widget>` custom element backed by
Preact. It resolves agent config over HTTP, opens a WebSocket, and renders a
floating chat UI with streaming, message queuing, and auto-reconnect.

```html
<kuralle-widget
  agent-url="https://your-api.example.com"
  agent-id="support"
  position="bottom-right"
  theme="light">
</kuralle-widget>
```

The widget calls `GET /api/agent/:agentId` on `agent-url` to resolve the
WebSocket URL, then connects directly to the agent. `WidgetClient` is the
programmatic form — `initWidget()`, `onMessages()`, `onConnectionChange()`,
`sendMessage()`, `dispose()`.

## Starting from a template

`npm create kuralle-agents@latest my-app --template nextjs-chatbot` scaffolds a
Next.js chat app with streaming UI, thread history, and a Kuralle `SessionStore`
that uses Postgres when `POSTGRES_URL` is set. It currently uses Kuralle 0.6 and
AI SDK 6, so check the generated `package.json` before you follow these notes. See
[references/authoring-modes.md](authoring-modes.md).

## Letting end users build agents

Different task, different guide: a form that produces agent definitions at
runtime is
[agent-builder-react](https://agents.kuralle.com/guides/agent-builder-react),
covering the builder API, compare-and-swap, and a `useChat` preview pane with
sticky thread pinning. This page is about clients that talk to an agent you
already defined.
