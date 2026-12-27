# @kuralle-agents/core

The runtime and primitives for building conversational AI agents with guarded procedures, routing, and durable tool execution.

> Version 0.29 replaces flows with Guarded Procedures. See [Upgrade to 0.29](https://agents.kuralle.com/upgrade-0-29/).

## Install

```bash
npm install @kuralle-agents/core ai@^7 zod@^4.1.8 @ai-sdk/openai@^4
```

`ai` and `zod` are peer dependencies. Replace `@ai-sdk/openai` with the provider for your model.

Core drives each conversation on Node.js, Bun and Workers. It calls the model through AI SDK, enforces tool policy and resumes journaled work after approval.

## What it does

`defineAgent` is the one agent primitive. Its behavior depends on the fields you set: `procedures` for a guarded process, `routes` for triage, `agents` and `handoffs` for composition. The runtime handles sessions, streaming, handoffs, and durable tool execution.

**Key exports:**

- **`defineAgent`** — define an agent; behavior is derived from which fields you set.
- **`defineProcedure`** — a multi-step process with a state schema, preconditions, confirmation, and effect classes.
- **`recoverOrphanedRuns` / `startRunSweeper`** — continue conversations whose process stopped in the middle of a turn.
- **`defineTool` + `buildToolSet`** — typed effect tools wired to both the model and the executor.
- **`defineSkill` + `AgentConfig.skills`** — progressively-disclosed procedural knowledge (`SKILL.md`-shaped): name+description always in the prompt, full body on `load_skill`, bundled resources on `read_skill_resource`. Four supply modes — inline, packaged directory, filesystem path, per-tenant resolver.
- **`createRuntime` / `Runtime`** — orchestrator: sessions, handoffs, streaming, approvals.
- **`MemoryStore`** — in-process `SessionStore`; use Postgres or your own store in production.
- **`HarnessConfig.escalation` + `resumeFromEscalation`** — the human-handoff loop: handoff brief, handler, ownership claim (via engagement), resume-with-resolution.
- **`RunOptions.wake` + `Scheduler`** — agent-initiated turns (follow-ups, cart abandonment) on in-process timers or Cloudflare DO alarms (`@kuralle-agents/cf-agent`).
- **`HarnessConfig.compaction`** — automatic history summarization + context-overflow recovery for long-running threads.
- **`factsExtractor()`** — built-in cross-session fact memory via `memory.extract`; merge-on-update with `includePrevious`, preload via `memory.preload`.
- **Built-in guardrails** — `createPromptInjectionGuard`, `createPiiInputGuard`/`OutputGuard`, `createModerationGuard`, `createGroundingValidator` (set them on `guardrails` or `validate`).
- **Simulation eval** — `simulateConversation` + `createJudge` + `runSimulationSuite`: persona-driven simulated users scored by an LLM judge.

## Usage

```ts
import { createRuntime, defineAgent, defineTool } from '@kuralle-agents/core';
import { openai } from '@ai-sdk/openai';
import { z } from 'zod';

const echo = defineTool({
  name: 'echo',
  description: 'Echo the input text',
  input: z.object({ text: z.string() }),
  execute: async ({ text }) => ({ echoed: text }),
});

const agent = defineAgent({
  id: 'support',
  instructions: 'You are a helpful support agent.',
  model: openai('gpt-6-luna'),
  tools: { echo },   // durable effect tools — model-visible AND executor-registered
});

const runtime = createRuntime({ agents: [agent], defaultAgentId: 'support' });

const handle = runtime.run({ input: 'Hello', sessionId: 'demo' });
for await (const part of handle.events) {           // events is a property, not a method
  if (part.type === 'text-delta') process.stdout.write(part.payload.delta);
  if (part.type === 'done') console.log('\nSession:', part.payload.sessionId);
}
await handle;   // resolves to TurnResult once the stream is consumed
```

## Single-run trace / `runOnce`

Use `runOnce` when an evaluator needs one complete, JSON-serializable turn instead
of a live stream. The trace includes the answer, tool roll-up, and nested spans.

```ts
const trace = await runtime.runOnce({
  sessionId: 'grounding-eval-42',
  input: 'What was my last invoice total?',
});

const judgeContext = {
  answer: trace.answer,
  evidence: trace.toolResults.map(({ name, result }) => ({ name, result })),
};

const verdict = await groundingJudge(judgeContext);
console.log(verdict, trace.usedTool, trace.traceId);
```

The root `turn` span records `attributes.ttftMs`, measured from trace creation to
the first non-empty client `text-delta`. This is client-observable TTFT: routing
and tool work performed before speech are intentionally included.

`runOnce` executes exactly one normal runtime turn and observes its existing event
stream. Runtime tracing also captures normal `run()` calls; trace persistence is
physically separate from the session store and durable effect journal.

## Observability

Tracing is enabled by default with an in-process `MemoryTraceStore`. Supply a native
store for durable reads and add any number of export sinks independently of
`sessionStore`:

```ts
import { createRuntime } from '@kuralle-agents/core';
import { PostgresTraceStore } from '@kuralle-agents/postgres-store';
import { Pool } from 'pg';

const traceStore = new PostgresTraceStore({
  client: new Pool({ connectionString: process.env.DATABASE_URL }),
  retentionMs: 7 * 24 * 60 * 60 * 1000,
});

const runtime = createRuntime({
  agents: [agent],
  defaultAgentId: 'support',
  tracing: {
    store: traceStore,
    sampling: 0.1,
    sinks: [externalSink],
    redact: (span) => ({
      ...span,
      attributes: { ...span.attributes, input: undefined, output: undefined },
    }),
  },
});

const latest = (await runtime.listTraces('session-42'))[0];
const trace = latest ? await runtime.getTrace(latest.traceId) : null;
```

Sink failures are swallowed and never change the run result. Redaction is off by
default for useful local debugging; use the hook above before persisting sensitive
tool inputs or outputs. Set `tracing.enabled: false` to disable capture.

### OTLP and Langfuse

The built-in exporter uses HTTP/JSON over `fetch`, so it runs in Bun, Node.js, and
Cloudflare Workers without a Node OpenTelemetry SDK:

```ts
import { langfuseSink, otelSink } from '@kuralle-agents/core';

const runtime = createRuntime({
  agents: [agent],
  defaultAgentId: 'support',
  tracing: {
    store: traceStore,
    sinks: [
      otelSink({ endpoint: 'https://collector.example.com', headers: { Authorization: 'Bearer token' } }),
      langfuseSink({ publicKey: env.LANGFUSE_PUBLIC_KEY, secretKey: env.LANGFUSE_SECRET_KEY }),
    ],
  },
});
```

Endpoints may include `/v1/traces`; otherwise the sink appends it. For self-hosted
Langfuse, pass its OTLP base URL as `endpoint`. Native span attributes, including
turn `ttftMs`, are exported with the `kuralle.` prefix (`kuralle.ttftMs`).

### AI SDK OpenTelemetry (v7)

Kuralle's native trace store (above) is independent from the Vercel AI SDK's
OpenTelemetry integration (`@ai-sdk/otel`). In AI SDK v7, telemetry is **opt-out**
once an integration is registered — Kuralle **does not** call `registerTelemetry`
at import time, so existing deployments stay silent until you opt in.

Two equivalent opt-in paths:

1. Call `registerAiSdkOpenTelemetry({ tracer })` before `createRuntime`, then set
   `aiSdkTelemetry: { enabled: true }` on the harness (registers if not already
   done and applies `recordInputs` / `recordOutputs` to every model call).
2. Set only `aiSdkTelemetry: { enabled: true, tracer }` — registration happens at
   runtime construction.

Omit both (default) and model calls emit no AI SDK spans. The `tracer` belongs on
the integration constructor, not on per-call `TelemetryOptions`.

## Guarded Procedures

A procedure declares the details to collect and the actions they lead to. The model collects the details in any order. Kuralle blocks an action until its state is valid, its precondition passes, and the user has confirmed:

```ts
import { defineAgent, defineProcedure } from '@kuralle-agents/core';
import { openai } from '@ai-sdk/openai';
import { z } from 'zod';

const booking = defineProcedure<{ date: string }>({
  id: 'booking',
  description: 'Book an appointment',
  stateSchema: z.object({ date: z.string().describe('YYYY-MM-DD') }),
  instructions: 'Read the date back and ask the user to confirm.',
  actions: {
    book: {
      description: 'Book the appointment',
      requiresConfirmation: true,
      effect: 'non_idempotent_write',
      completesProcedure: true,
      execute: async ({ state }) => ({ booked: true, date: state.date }),
    },
  },
});

const agent = defineAgent({
  id: 'booking',
  instructions: 'You are a booking agent.',
  model: openai('gpt-6-luna'),
  procedures: [booking],
});
```

`effect` decides what happens when a call is interrupted before its result is saved. The default, `idempotent_write`, allows a repeat. See the [procedures guide](https://agents.kuralle.com/guides/procedures).

## Durable execution

Kuralle records what the model asked for, and each tool call before and after it runs. A retried turn follows those records instead of asking the model again, and reuses finished results. If a call was interrupted, the next turn throws `UncertainEffectError`. See [Recover an uncertain tool call](https://agents.kuralle.com/guides/durable-execution#recover-an-uncertain-tool-call).

A process holds a lease while it runs a turn, and renews it until the turn ends. `recoverOrphanedRuns` continues runs whose lease expired, and `startRunSweeper` does so on a schedule. Pass `runStore` to keep runs apart from sessions, for example `PostgresRunStore`.

## Routing

```ts
const triage = defineAgent({
  id: 'triage',
  model: openai('gpt-6-luna'),
  routes: [
    { agent: 'billing', when: 'billing question' },
    { agent: 'support', when: 'support request or anything else' },
  ],
});
```

With only `routes`/`agents` and no answering surface (no `instructions`, `tools`, or `procedures`), `triage` derives as a **pure dispatcher**: it silently classifies and routes. The decision is model-reasoned over the `when` descriptions and never surfaces to the user. Model every fallback as a normal route with a semantic `when` (e.g. "or anything else") — there is no `routing.default`. Optionally set `routing: { model }` to pick the control-reasoning model.

## Skills

A skill is reusable procedural knowledge the model pulls in on demand — a tool executes, a skill teaches:

```ts
import { defineSkill } from '@kuralle-agents/core';

const returnsPolicy = defineSkill({
  name: 'returns-policy',
  description: 'Returns, refunds, and the 30-day window. Use when a customer asks about returning an order.',
  instructions: '1. Confirm the order id.\n2. If under 30 days old, it is returnable.',
  allowedTools: ['lookup_order'],
});

const agent = defineAgent({
  id: 'support',
  model: openai('gpt-6-luna'),
  tools: { lookup_order: lookupOrder },
  skills: [returnsPolicy], // or a packaged directory, a workspace path, or a per-tenant resolver
});
```

Only `name` + `description` sit in every prompt; the full body loads via `load_skill` and bundled
resources via `read_skill_resource`, only when the model needs them. `allowedTools` is enforced at
the tool boundary once the skill activates — a guard-rail for an honest model, not an adversarial
boundary; see the [Skills guide](https://agents.kuralle.com/guides/skills) for the four supply
modes and the full frontmatter contract.

## Sessions

`createRuntime` defaults to an in-process `MemoryStore`. Pass a `sessionStore` to use a durable backend:

```ts
import { createRuntime } from '@kuralle-agents/core';
import { PostgresSessionStore } from '@kuralle-agents/postgres-store';
import { Pool } from 'pg';

const client = new Pool({ connectionString: process.env.DATABASE_URL });

const runtime = createRuntime({
  agents: [agent],
  defaultAgentId: 'support',
  sessionStore: new PostgresSessionStore({ client }),
});
```

## HTTP streaming (web)

For React and other web clients, return a native AI SDK `UIMessageStream`. `useChat` reads it without an adapter:

```ts
const handle = runtime.run({ input: 'Hello', sessionId: 'demo' });
return handle.toUIMessageStreamResponse({ sessionId: 'demo' });
```

Kuralle events (handoffs, safety blocks, approval requests, interactive choices) arrive as typed `data-kuralle-*` parts. Import `KuralleUIMessage` and `KuralleDataParts` for compile-time-safe `message.parts` and `useChat({ onData })` handlers.

For non-UI consumers (curl, custom transports), use `handle.toResponseStream('sse')` to emit raw `StreamPart` JSON-SSE. Or use `@kuralle-agents/hono-server` — `POST /api/chat/sse` defaults to native `UIMessageStream`; add `?format=raw` for raw `StreamPart` events.

## Related

- [`@kuralle-agents/hono-server`](https://www.npmjs.com/package/@kuralle-agents/hono-server) — HTTP/SSE/WebSocket router for Node.js or Bun.
- [`@kuralle-agents/cf-agent`](https://www.npmjs.com/package/@kuralle-agents/cf-agent) — Cloudflare Workers / Durable Objects integration.
- [`@kuralle-agents/postgres-store`](https://www.npmjs.com/package/@kuralle-agents/postgres-store) — Postgres stores for sessions, runs, memory, and traces.
