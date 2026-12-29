# Verified API shapes

Signatures below were read from `packages/core/src/` in this repository. Confirm
against source before relying on a detail that matters — the file path is given
for each.

## `defineAgent`

`packages/core/src/types/agentConfig.ts`. Exported from `@kuralle-agents/core`.

```typescript
defineAgent({
  id: string,
  name?: string,
  description?: string,
  instructions?: Instructions,           // string | ({ state }) => string | Promise<string>
  model?: LanguageModel,
  controlModel?: LanguageModel,          // routing, memory extraction, compaction
  tools?: Record<string, AnyTool>,       // durable, model-callable effects
  globalTools?: Record<string, AnyTool>, // read-only tools available on every turn
  procedures?: ProcedureDefinition[],
  routes?: Route[],
  routing?: RoutingPolicy,
  agents?: AgentConfig[],
  handoffs?: string[],                   // agent ids this agent may transfer to
  knowledge?: AgentKnowledge,
  memory?: AgentMemory,
  guardrails?: Guardrails,
  limits?: Limits,
  validate?: ValidationCapability[],
  policy?: Policy,
  workspace?: AgentWorkspaceConfig,
  skills?: SkillSource,
})
```

Behavior is derived from populated fields:

| Populate | The agent becomes |
|---|---|
| `tools` | A durable tool-calling agent |
| `procedures` | An agent that collects details and runs guarded actions |
| `routes` + `routing` | A triage router |
| `agents` + `handoffs` | A composition wrapper |
| `workspace` + `skills` | A file-native, progressively instructed agent |

These combine. One agent can hold tools, procedures, and routes at once.

`controlModel` defaults to `model`. Set it to run routing, memory
extraction, and compaction on a different model from the replies.

`knowledge.autoRetrieve` declares who invokes retrieval, not whether retrieval
exists. `true` (the default) pre-injects snippets into the system prompt before
every answering turn. `false` skips pre-injection and wires a `knowledge_search`
tool the model calls on its own. The two are mutually exclusive. Omit
`knowledge` to disable retrieval.

## `defineTool`

`packages/core/src/tools/effect/defineTool.ts`.

```typescript
defineTool({
  name?: string,
  description: string,                   // required
  input?: ZodSchema | StandardSchemaV1,
  output?: …,
  execute: (args, ctx?) => Promise<R> | AsyncIterable<R>,   // required
  needsApproval?: boolean,               // sugar for a policy returning `ask`
  interruptible?: boolean,               // stop when the user interrupts; for tools that only read
  interim?: string,                      // text shown while the tool runs; marked `interim` on `text-start`
  interimAfterMs?: number,
  timeoutMs?: number,
  replay?: boolean,
  parallelSafe?: boolean | ((args) => boolean),
  idempotencyKey?: (args) => string,
  retryPending?: boolean,                // re-run after an interrupted call; only when repeating is safe
  onError?: (error, args) => Promise<R> | R,
})
```

`filler` and `estimatedDurationMs` are deprecated aliases of `interim` and
`interimAfterMs`.

`parallelSafe` is never model-controlled. Only the tool author asserts it. The
function form receives raw, unvalidated model args and must not throw; a throw or
a non-boolean return is treated as not parallel-safe.

Return an `AsyncIterable` from `execute` to stream progress.

Pass the tool record to `defineAgent({ tools })`. The runtime derives the AI SDK
`ToolSet` and routes every call through the durable effect log. Convert a raw AI
SDK tool with `wrapAiSdkTool()` before it enters either record.

### Control results

Ordinary tools return data. Two helpers return text the model reads to decide
what to say next:

```typescript
import { toolDeniedResult, toolErrorResult } from '@kuralle-agents/core';
```

Produce them with these helpers rather than hand-rolling the shape. The
`__denied` marker is load-bearing inside `core`.

### Durability

The model's tool calls are saved before they run. A turn that continues after a
crash follows them without asking the model again, and a finished step replays
without re-executing. A call interrupted between execute and finalize throws
`UncertainEffectError` and blocks the session until you record its outcome with
`finalizeStep`. The model then reads that outcome. A process that lost its run to
another one throws `RunLeaseLostError`; do not retry that turn. Set `retryPending: true` only when repeating the
call is safe. Pass `ctx.effectKey` to external services that accept one. See
[recover an uncertain tool call](https://agents.kuralle.com/guides/durable-execution#recover-an-uncertain-tool-call).

## `defineProcedure`

`packages/core/src/harness/procedure.ts`. Exported from `@kuralle-agents/core`.

```typescript
defineProcedure<TState>({
  id: string,                            // letters, digits, `_`, `-`; the tool prefix
  description: string,                   // when to use the procedure
  stateSchema: z.ZodObject,              // the details to collect
  required?: string[],                   // default: fields that are not optional
  instructions: string,                  // shown while the procedure is in progress
  actions: Record<string, GuardedAction<TState>>,
})

interface GuardedAction<TState> {
  description: string;
  input?: z.ZodObject;                   // extra arguments, not stored in state
  canRun?: (state: Partial<TState>) => true | string;   // a string blocks and explains
  requiresConfirmation?: boolean;        // wait until the user agrees to the current values
  effect?: 'read' | 'idempotent_write' | 'non_idempotent_write';   // default idempotent_write
  needsApproval?: boolean;               // pause for a person
  completesProcedure?: boolean;
  execute: (args: { state: TState; input; toolCtx? }) => Promise<unknown>;
}
```

The model gets one tool to save fields, `<id>__update`, and one per action,
`<id>__<action>`. A blocked call returns `{ ok: false, blocked: true, reason }`.

Checks run in this order: policy, state schema, `canRun`, confirmation, approval.
Three consequences to plan for:

- `requiresConfirmation` needs a user reply that agrees. The agent's `controlModel` judges it in
  any language, which adds one short model call. A wake, a run without input, and a handoff do
  not count. Replace the judge with `confirmationCheck` on `createRuntime`; scripted tests need it.
- A completed action can run again in a later turn. Use a business key to make a
  repeat harmless.
- `canRun` must be synchronous and free of side effects. It also runs while the
  prompt is built, when fields may be missing.

Read saved values with `readProcedureValues(runState.state, id)`.

## `createRuntime`

`packages/core/src/runtime/Runtime.ts`. `HarnessConfig` is the runtime-wide
default layer; `AgentConfig` overrides it per agent.

```typescript
createRuntime({
  agents: AgentConfig[],                 // required
  defaultAgentId: string,                // required
  sessionStore?: SessionStore,           // defaults to in-process MemoryStore
  defaultModel?: LanguageModel,
  tools?: Record<string, AnyTool>,
  driver?: ChannelDriver,
  knowledge?: KnowledgeProviderConfig,
  policy?: Policy,
  hooks?: Hooks,
  maxHandoffs?: number,
  terminalHandoffTargets?: string[],
  silentHandoff?: boolean,               // default true
  handoffInputFilter?: HandoffInputFilter,
  compaction?: CompactionConfig,
  escalation?: EscalationConfig,
  transcriptionModel?: TranscriptionModel,
  defaultWorkingMemoryStore?: PersistentMemoryStore,
  extractedValueStore?: ExtractedValueStore,
  tracing?: TracingConfig,               // read-only observability, independent of session state
  aiSdkTelemetry?: AiSdkTelemetryConfig | boolean,   // opt-in @ai-sdk/otel spans
  runStore?: RunStore,                   // defaults to the session store
  runLeaseTtlMs?: number,                // default 30_000; renewed on a timer while a turn runs
  eventLog?: SessionEventLog,
})
```

Set `policy` on `HarnessConfig` for a runtime default, and on `AgentConfig` when
one agent needs its own — which is what a delegated read-only worker needs.

## Tracing

`packages/core/src/runtime/Runtime.ts` reads `tracing` at construction;
`@kuralle-agents/core/tracing` exports the store types, and
`@kuralle-agents/core/tracing/testing` the test doubles.

```typescript
createRuntime({
  // …
  tracing: {
    enabled?: boolean,          // false disables collection entirely
    store?: TraceStore,         // where spans land
    sinks?: TraceSink[],        // additional consumers; a sink that is also a store can serve as `store`
    sampling?: number | ((ctx: { sessionId: string; input?: unknown }) => boolean),
    redact?: (span: AgentSpan) => AgentSpan | null,   // return null to drop the span
  },
});
```

`sampling` is a rate or a predicate, not a config object. `redact` is a function
run per span: return a modified span, or `null` to drop it.

Tracing is read-only observability configured independently of durable session
state — turning it off changes what you can see, never what the agent does.

Store backends follow the same split as sessions: in-memory for development,
Postgres on a server, `SqlTraceStore` from `@kuralle-agents/cf-agent`
on Durable Objects. Read traces with `kuralle trace` (add `--store` for
persisted ones) or embed `@kuralle-agents/trace-ui`.

`aiSdkTelemetry` is separate and opt-in. Omitted or disabled, Kuralle registers
no `@ai-sdk/otel` integration and model calls emit no SDK spans. Enabled, it
registers once at runtime construction. Export to OTLP or Langfuse is configured
on top of that — see
[observability](https://agents.kuralle.com/guides/observability).

For evaluation rather than production tracing, `runtime.runOnce(opts)` runs one
turn and resolves to an `AgentTrace` you can assert against — the same options
as `run`, but you get the trace instead of a stream. `runOnce` is also exported
standalone from `@kuralle-agents/core`. For multi-turn evaluation, `core`
exports `simulateConversation`, `createJudge`, and
`runSimulationSuite`.

## `runtime.run` and `TurnHandle`

`RunOptions` (`Runtime.ts`) — the fields you reach for most:

```typescript
runtime.run({
  input?: UserInputContent,   // text, or AI SDK multimodal parts
  sessionId?: string,
  userId?: string,
  agentId?: string,
  runId?: string,             // re-enter an interrupted run; equals the sessionId
  idempotencyKey?: string,    // the same key never runs twice (covers both `input` and `wake` turns)
  signalDelivery?: SignalDelivery,   // an approval decision
  wake?: WakeOptions,         // proactive turn — mutually exclusive with `input`
  callerInstructions?: string,
})
```

`TurnHandle` (`packages/core/src/types/stream.ts`) extends
`Promise<TurnResult>`:

```typescript
interface TurnHandle extends Promise<TurnResult> {
  readonly events: AsyncIterable<StreamPart>;   // a property, not a method
  readonly runId: Promise<string>;              // resolves when the run opens
  toResponseStream(format?: 'sse' | 'ndjson'): ReadableStream;
  toUIMessageStreamResponse(opts?: { sessionId?: string }): Response;
  cancel(reason?: string): void;
}
```

Two methods change the saved conversation between turns, without running the model:

```typescript
await runtime.run({ sessionId, input, turnId });
await runtime.correctTurn(sessionId, turnId, {   // false when that turn is not the newest
  received: string[],        // what the user really got; [] for nothing
  cutShort?: boolean,        // a read-back in this reply no longer counts as shown
  withdrawInput?: boolean,   // the user took the message back
});
await runtime.appendHistory(sessionId, messages, turnId?);   // ModelMessage[], no system role
```

Use them when delivery can stop halfway, as on a phone call. Finished tool calls stay. Never edit
`runState.messages` yourself. Type an adapter with `Pick<Runtime, ...>`
of the methods it calls. On Cloudflare,
`KuralleAgent.getRuntime()` gives the runtime of the chat; do not build a second one.

Do not confuse `TurnHandle` with `RunHandle` — `RunHandle` is the run descriptor
(`runId`, `sessionId`, `status`, `activeAgentId`, `waitingFor`).

### Stream events

| Event type | When | Key fields |
|---|---|---|
| `text-start` | Assistant message begins | `payload.id` |
| `text-delta` | Each text chunk | `payload.id`, `payload.delta` |
| `text-end` | Message complete | `payload.id` |
| `text-cancel` | Partial message retracted by a gate | `payload.id`, `payload.reason` |
| `tool-call` | Before a tool executes | `payload.toolName`, `payload.args` |
| `tool-result` | After a tool executes | `payload.toolName`, `payload.result` |
| `error` | The turn failed | `payload` |
| `done` | Turn ended — successfully or not | `payload.sessionId` |

A failed turn emits `model-call-start → error → model-call-end → done`.
The `for await` loop drains that and completes without throwing, so handling
only `text-delta` and `done` prints a session id on a turn that entirely failed.
`await handle` is the error boundary — a failed turn throws there and nowhere
else.

Save `payload.sessionId` from `done` and pass it back to continue the session.
The runtime assigns one on the first turn.

For a web UI, `POST /api/chat/sse` on `@kuralle-agents/hono-server` returns a
native AI SDK `UIMessageStream`. Point `useChat<KuralleUIMessage>` at it — no
bridge. Append `?format=raw` for raw `StreamPart` JSON-SSE, or, on a deployment
thread route, `?format=events` for the `LoggedEvent` NDJSON that carries the
session log's `index`, `eventId` and `at`.
