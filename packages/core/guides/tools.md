# Tools

Define typed tools, control how they run, and make remote writes safe to recover.

A tool is a typed function the model can call. `defineTool` combines an `execute` function with a Zod schema for its input.

When a call needs details collected over several turns, a precondition, or the user's confirmation, make it an action of a [Guarded Procedure](./procedures.md) instead.

## Defining a tool

```typescript
import { z } from 'zod';
import { defineTool } from '@kuralle-agents/core';

const echo = defineTool({
  name: 'echo',
  description: 'Echo back the provided text',
  input: z.object({ text: z.string() }),
  execute: async ({ text }) => ({ echoed: text }),
});
```

`name` and `description` go directly into the model's tool schema. Keep descriptions accurate — the model uses them to decide when to call the tool.

`input` is a Zod object schema. Kuralle validates the model's arguments against it before calling `execute`.

`execute` receives the validated input and returns any value. The return value is serialized and passed back to the model as the tool result.

### Know what started the turn

A turn starts with a user message or with a wake, such as a scheduled reminder. `ctx.wake` holds the wake's `reason` and `payload`, and is `undefined` when a user wrote. Use it for a tool that behaves differently when nobody asked:

```typescript
const logContact = defineTool({
  name: 'log_contact',
  description: 'Record this contact with the customer',
  input: z.object({ note: z.string() }),
  execute: async ({ note }, ctx) => {
    const direction = ctx?.wake ? 'outbound' : 'inbound';
    return contacts.insert({ note, direction, loanId: ctx?.wake?.payload?.loanId });
  },
});
```

Your code sets the wake, not the model, so a tool can trust its payload.

The wake is saved with the run. If the turn pauses for approval, fails, or loses its process, the call that continues it has the same `ctx.wake`, and the model sees the same wake note. It ends when the turn completes or when the user writes. The payload is saved as JSON, so use plain values.

## Wiring a tool to an agent

Pass your effect tools as a single `tools` record on the agent. Kuralle shows them to the model and records each call in its journal.

```typescript
import { defineAgent } from '@kuralle-agents/core';

const tools = { echo };

const agent = defineAgent({
  id: 'support',
  instructions: 'Use the echo tool when asked.',
  model: openai('gpt-6-luna'),
  tools,
});
```

## Use an AI SDK tool

A tool created with the AI SDK's `tool()` function runs outside Kuralle's journal and policy. Wrap it before you add it to an agent:

```typescript
import { wrapAiSdkTool } from '@kuralle-agents/core';

const tools = { search_docs: wrapAiSdkTool('search_docs', aiSdkSearchTool) };
```

To go the other way, `buildToolSet({ echo })` returns an AI SDK `ToolSet` with each tool's name, description, and input schema. It leaves out `execute`, so use it only when you call the AI SDK yourself.

## Durable execution

Kuralle saves the intent to call a tool before it runs, and the outcome when it finishes. A finished call returns its saved result on retry, unless the tool sets `replay: false`.

Each call receives a stable key as `ctx.effectKey`, including after approval. Forward it to remote services that support idempotency.

If the process stops after the remote service accepts a write but before Kuralle saves the result, the outcome is unknown. Kuralle raises `UncertainEffectError` instead of repeating the call. Set `retryPending: true` only when repeating is safe: the tool only reads data, or the service deduplicates by `ctx.effectKey`.

See [Recover an uncertain tool call](./durable-execution.md#recover-an-uncertain-tool-call) for the full procedure.

A tool that started also finishes when the user interrupts. See [Let the user interrupt](#let-the-user-interrupt). A timed-out request can leave a remote write uncertain, so check the service before repeating it.

## Limit tool calls

Set `limits` on the agent to bound how much work one turn can do:

```typescript
const agent = defineAgent({
  id: 'support',
  instructions: 'Answer order questions.',
  model: openai('gpt-6-luna'),
  tools,
  limits: { maxSteps: 6, maxToolCalls: 12 },
});
```

| Limit | What it bounds | Default |
|---|---|---|
| `maxSteps` | Model requests that can use tools, before a final answer without tools | 5 |
| `maxToolCalls` | Tool calls in one tool loop | No limit |
| `maxToolConcurrency` | Parallel-safe calls running at once | 8 |
| `maxToolResultTokens` | Size of one tool result as the model sees it | 8,000 |

One step can request several tools, so set `maxToolCalls` when the number of calls matters. If a batch would go over the limit, none of its calls run and the turn emits `turn-incomplete` with the reason `tool-budget`.

## Parallel execution

By default, tools in the same model turn run one at a time through the durable effect log. Mark a tool `parallelSafe: true` to let it run concurrently with other parallel-safe tools called in the same turn — safe for independent reads, not for tools that mutate shared state. A tool can call other tools with `ctx.tool`. Those calls also run one at a time unless they are parallel-safe:

```typescript
const get_weather = defineTool({
  name: 'get_weather',
  description: 'Current weather for a city',
  parallelSafe: true,
  input: z.object({ city: z.string() }),
  execute: async ({ city }) => fetchWeather(city),
});
```

`parallelSafe` also accepts a **predicate over the arguments**, for a tool whose safety depends on
what it was asked to do — a read mode and a write mode behind one name:

```typescript
const storage = defineTool({
  name: 'storage',
  description: 'Read or write a key',
  // Evaluated on the RAW model arguments, before schema validation, so it must be total.
  // Any throw or non-boolean return fails closed to serial.
  parallelSafe: (args) => (args as { op?: string }).op === 'read',
  input: z.object({ op: z.enum(['read', 'write']), key: z.string() }),
  execute: async ({ op, key }) => (op === 'read' ? read(key) : write(key)),
});
```

The model cannot influence the decision either way — the predicate is yours, and it runs before
anything the model supplied has been validated.

`replay: false` does **not** imply parallel-safe. They are unrelated properties: one means "do not
journal this step", the other means "safe to run concurrently with siblings". Declare `parallelSafe`
explicitly. The runtime pre-assigns journal ordinals for the batch (`reserveSteps`) so replay stays
aligned no matter which parallel call finishes first, and results are appended to the transcript in
**source order** rather than completion order, so a replayed run rebuilds the same layout.

A batch is bounded at **8 concurrent calls** by default. That is measured, not arbitrary: above
roughly eight-way in-process concurrency the run store's optimistic-concurrency check starts
rejecting writes, and against the durable store 20 unbounded parallel calls executed only 8 — the
rest threw `Stale write for session …` without ever reaching their executor. Lower it with
`limits.maxToolConcurrency` when tools open sockets, spawn subprocesses, or hit a rate-limited API:

```typescript
const agent = defineAgent({
  id: 'support',
  instructions: 'Answer order questions.',
  model: openai('gpt-6-luna'),
  tools,
  limits: { maxToolConcurrency: 4 },
});
```

## Result size

A tool result is capped at about 8,000 tokens where it enters the transcript, so one large payload cannot be re-sent to
the model on every subsequent turn. Truncation is middle-out — the end of a payload usually holds
the error, the total and the last record — and `ctx.tool()` and the durable journal keep the full
untruncated value. Only what the model reads is bounded. Change the cap with `limits.maxToolResultTokens`.

## Timeouts and cancellation

`timeoutMs` bounds a call. The timeout arrives at the tool as an **abort on `ctx.abortSignal`**, so a tool that watches the signal stops working when the runtime stops waiting:

```typescript
const fetch_report = defineTool({
  name: 'fetch_report',
  description: 'Fetch a report from the reporting service',
  timeoutMs: 5_000,
  input: z.object({ id: z.string() }),
  execute: async ({ id }, ctx) =>
    fetch(`/reports/${id}`, { signal: ctx?.abortSignal }).then((r) => r.json()),
});
```

The call rejects with `ToolTimeoutError` either way. Passing the signal through is what stops the work; without it the request keeps running to completion after its result has been discarded.

## Let the user interrupt

A caller speaks over the agent, or a user sends a correction. By default, a tool that is already running finishes. The next turn waits for it and the model reads its real result, so a refund is not made twice or reported as cancelled. Calls that did not start yet do not run.

For a tool that only reads, set `interruptible: true`. It gets the abort in `ctx.abortSignal`, and the next turn does not wait for it:

```typescript
const find_order = defineTool({
  name: 'find_order',
  description: 'Look up an order',
  input: z.object({ id: z.string() }),
  interruptible: true,
  execute: async ({ id }, ctx) => orders.get(id, { signal: ctx?.abortSignal }),
});
```

| The tool | What the model reads in the next turn |
|---|---|
| Finished | Its result |
| Did not start | That it was not run |
| Was stopped while it ran | `OUTCOME_UNKNOWN`: it may or may not have taken effect |

A tool that hangs must not block the conversation. After an interruption, the next turn waits until the tool's `timeoutMs`, or 30 seconds if it has none. Set `timeoutMs` on every tool that calls another service.

`knowledge_search`, the skill tools, and procedure actions with `effect: 'read'` are interruptible. The tools of an MCP server are not, because the server's own hints are not trusted.

## Recovering from tool errors

A tool that throws fails the call, and the model sees a generic failure. Give it an `onError` to return something the model can act on instead:

```typescript
const check_stock = defineTool({
  name: 'check_stock',
  description: 'Check warehouse stock',
  input: z.object({ sku: z.string() }),
  execute: async ({ sku }) => warehouse.stock(sku),
  onError: (error, { sku }) => ({ sku, available: null, reason: error.message }),
});
```

The recovered value is validated against `output` and journaled as the success it became, so a replay returns it without re-running the tool.

`onError` is deliberately **not** called for a timeout, an abort, a schema violation, or an approval decision. Those are facts about the run, not results a tool may reinterpret.

If the model calls a tool that does not exist, or one that is hidden at that moment, the turn continues. The model reads that the tool is not available and which tools are. No other call from the same answer runs, and the model is told so.

## Say something while a slow tool runs

Set `interim` to a line that the user gets when the tool takes longer than `interimAfterMs`:

```typescript
const findOrder = defineTool({
  name: 'find_order',
  description: 'Find an order by its number',
  input: z.object({ number: z.string() }),
  interim: 'One moment, I am looking it up.',
  interimAfterMs: 800,
  execute: async ({ number }) => orders.find(number),
});
```

The line arrives as ordinary text parts, so every client shows it. It is not part of the reply: it is not saved in the conversation and is not in `result.text`. To tell it apart in the stream, read `interim` on the `text-start` part:

```typescript
for await (const part of handle.events) {
  if (part.type === 'text-start' && part.payload.interim) {
    console.log('waiting for', part.payload.interim.toolName);
  }
}
```

Use this when you measure how long the first word of the answer takes. Otherwise the interim line counts as the answer.

## Streaming progress from a tool

A tool can be an async generator. Each `yield` is emitted immediately as an internal `tool-result` part marked `preliminary: true`; the aggregate is still the tool's result and the only thing journaled:

```typescript
const migrate = defineTool({
  name: 'migrate',
  description: 'Run a migration, reporting progress',
  input: z.object({ table: z.string() }),
  execute: async function* ({ table }) {
    for (const batch of batches(table)) {
      yield { migrated: batch.count };
    }
  },
});
```

Because only the aggregate is journaled, a replayed call emits no preliminary parts — replay stays deterministic.

## Overriding the idempotency key

Every tool call is keyed automatically — a hash of the run, its position in the effect log, and `{ name, args }`. That's a stable identity as long as `args` uniquely identifies the call. When it doesn't (for example, args include a fresh nonce), override the key with `idempotencyKey`. Return a value that identifies one business operation. Two calls with the same key in a run count as the same call, so never use a value such as an amount that separate operations can share:

```typescript
const chargeCard = defineTool({
  name: 'charge_card',
  description: 'Charge a customer for an amount',
  input: z.object({ orderId: z.string(), amount: z.number(), nonce: z.string() }),
  idempotencyKey: ({ orderId }) => `charge:${orderId}`,
  execute: async ({ orderId, amount }, ctx) => processCharge(orderId, amount, ctx?.effectKey),
});
```

See [Durable Execution](./durable-execution.md#idempotency-keys) for how the effect log and idempotency keys work end to end.

## Multiple tools

```typescript
const tools = {
  lookup_order: lookupOrder,
  cancel_order: cancelOrder,
  create_ticket: createTicket,
};

const agent = defineAgent({
  id: 'support',
  instructions: '...',
  model: openai('gpt-6-luna'),
  tools: tools,
});
```

## Example

`echo-tool.ts`:

```typescript
import { openai } from '@ai-sdk/openai';
import { z } from 'zod';
import { defineAgent, defineTool, createRuntime } from '@kuralle-agents/core';

// Define a tool with a Zod input schema and an async execute function
const echo = defineTool({
  name: 'echo',
  description: 'Echo back the provided text',
  input: z.object({ text: z.string() }),
  execute: async ({ text }) => ({ echoed: text }),
});

// Attach the tool to an agent with `tools: { echo }`.
const agent = defineAgent({
  id: 'support',
  instructions: 'Use the echo tool when asked.',
  model: openai('gpt-6-luna'),
  tools: { echo },
});

const runtime = createRuntime({ agents: [agent], defaultAgentId: 'support' });

const handle = runtime.run({ input: 'Echo "hello world"' });
for await (const part of handle.events) {
  if (part.type === 'text-delta') process.stdout.write(part.payload.delta);
  if (part.type === 'done') console.log('\nDone.');
}
await handle;
```
