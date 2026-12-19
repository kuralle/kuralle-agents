# Flow Execution Model

How Kuralle runs flow nodes, handles questions and corrections, and pauses between turns.

Each node in a flow returns a **transition**, and the engine follows it to the next node. Model text never moves the flow by itself. This page explains what the engine does between those steps. To write a flow, start with the [Flows guide](./flows.md).

## The engine loop

When a flow is active, the runtime runs one loop over the graph:

1. **Resolve the entry node** — the active node recorded on the run, or the flow's `start` on first entry. This is the resume point: a flow that suspended mid-graph re-enters at the node it left, not at the beginning.
2. **Dispatch the node** — run it according to its kind (below) and get back a transition.
3. **Act on the transition:**
   - `end` / `handoff` → leave the flow.
   - `escalate` → pause the run until a person resumes it, then hand off to `human`.
   - `stay` → pause for the next user turn, or consume buffered input and continue.
   - a node (`goto`) → **verify** the current node, check the **oscillation guard**, **reduce** the transition (reshape context, merge data, emit events), persist, and advance.
4. Repeat until a terminal transition or a pause.

The loop returns one of three results to the host: the flow **ended**, it wants a **handoff**, or it is **awaiting user** input.

## How each node kind is dispatched

| Kind | What runs | How the next move is chosen |
|---|---|---|
| `action` | Your `run(state, ctx)` — no model call | Its return value, normalized |
| `decide` | A structured model call against the node's `schema`. With `confirmGate`, a local check of the reply and no model call | `decide(data, state)`, or the gate's matching branch |
| `reply` | A model turn — or the node's authored `response(state)` rendered by the engine, no model call | `next(turn, state)`, or `stay` if no `next` |
| `collect` | The extraction loop (below) | `onComplete(data, state)` once the schema is satisfied |

A `reply` node with a `response` is **engine-rendered**: the text is emitted verbatim and the turn is tagged `rendered: 'engine'` in the trace (a spoken model turn is `rendered: 'model'`). Declarative flows run through the same engine; in the JSON dialect (see [Dynamic Flows](./dynamic-flows.md)) consecutive `generate: true` reply chains are additionally **batched into one model call** per segment.

`action` is the only kind handed the durable `ctx` directly — `ctx.tool`, `ctx.approve`, `ctx.signal`, `ctx.now`, `ctx.uuid`, `ctx.emit`. The [durable-execution rules](./durable-execution.md) (use `ctx.now()` not `Date.now()`, keep effect order stable) apply specifically to `action` logic.

`decide` requires a channel driver that supports structured output; it produces *data*, and your `decide` function turns that data into a transition.

A `reply` node also handles **interruption**: if the turn is interrupted (barge-in), the engine waits for the user, appends their input, and re-dispatches the same node.

## Questions during a flow

Users often ask something else before they answer. In an agent with flows, Kuralle handles this at `collect` nodes, and at `reply` nodes that receive a new message:

| The message | What Kuralle does |
|---|---|
| Fills a field and asks a question (`Friday. Is parking free?`) | Saves the field, answers the question, then asks only for what is still missing |
| Belongs to another flow | Runs the other flow, then returns to the same node |
| Asks any other question | Answers it, then asks for the missing field again |
| Is not a question and belongs to another agent | Hands off, which leaves the current flow |

Answers use the agent's `instructions`, `globalTools`, and memory tools. The agent's regular `tools` are not available, so put read-only lookups you want mid-flow in `globalTools`.

The message that starts a flow is never treated as an aside.

> **Note**
>
> Kuralle recognizes a question by a question mark in any supported script, or by an English question word at the start of the message.

## Transitions

The engine accepts these return values:

| You return | What happens |
|---|---|
| a node object registered in `flow.nodes` | `goto` that node |
| `{ goto: 'nodeId', data? }` | `goto`, merging `data` into flow state |
| `{ end: reason }` | finish the flow |
| `{ handoff, reason }` | hand off to another agent |
| `{ escalate: reason }` | pause on an `__escalate` signal, then hand off to `human` when it is resumed |
| `'stay'` | stay on this node for another user turn |

Anything else throws — a malformed transition fails loudly rather than silently doing nothing. Inline node definitions and thunks (`() => node`) are not transitions: `defineFlow` rejects them at definition time (`inline-transition-target`), because a target with no registered identity cannot survive a parked run's resume.

## Reducing a transition: context and data

When the engine moves from one node to the next, it emits `node-exit` → `flow-transition` → `node-enter`, merges any `data` into the flow state, and applies the **context strategy** for the node being entered.

Context strategy controls the message history the next model call sees. Resolution order is **node `context` (reply nodes only) → flow `context` → `append`**:

- `append` *(default)* — keep the full history.
- `reset` — keep system messages and the last user message only.
- `reset_with_summary` — summarize the prior turns into a single system message (falls back to `reset` if the summary is empty).

This is how a long flow keeps the model focused per stage instead of dragging the entire transcript through every node.

## Two safety gates

**Verify** runs on a node *before* a `goto` out of it commits. A node's `outputSchema` (or a `verify.check` predicate) validates the merged `{ ...state, ...data }`; the `check` form can also inspect the durable step log. On failure the flow does **not** advance — it holds position and returns *awaiting user*, so the next turn can supply what's missing.

**Oscillation guard** counts how many times each `from → to` edge is used in one turn. If the count passes the flow's `maxOscillations` (default `2`), the engine emits an `error` event and stops the loop. It moves to the node with the id `escalate` if the flow has one, or ends the flow with the reason `error_degraded`.

## Post-run verification gates

A flow can declare `gates` — checks the engine evaluates over the run record when the flow reaches a terminal transition. Two kinds, two severities:

- `kind: 'predicate'` — a declarative predicate over `input`, `state`, `results`, and `requestContext`.
- `kind: 'judge'` — a structured model verdict over an explicit allow-list of run-record paths (`inputs`), with an optional `rubric`. Requires `flowGateJudge` (a provider or a `LanguageModel`) on the harness config; an absent judge is an execution error.

Each gate is `severity: 'blocking'` or `'advisory'`. A failed blocking gate — or **any gate that failed to execute**, regardless of declared severity — sets the run's `verification` record to `outcome: 'failed-verification'` and the turn ends with that reason; advisory failures are recorded in the verdicts but do not block. The verdicts travel on the `flow-end` event, so a consumer sees exactly which gate failed and why.

## The `collect` extraction loop

A `collect` node repeats these steps until its data is complete:

1. **Check for completion.** If the collected data satisfies the schema, call `onComplete`. A new message is read first, so a correction such as "no, Tuesday" can replace an earlier value.
2. **Wait if there is nothing new to read.** Send the `ask` message and end the turn.
3. **Check the turn limit.** After `maxTurns` (default `10`), `escalate` and name the missing fields. Incomplete data never reaches `onComplete`.
4. **Remove invalid values.** A saved value that fails the schema counts as missing, so the user is asked again.
5. **Run local `resolvers`.** `enum_check`, `range`, and `jsonpath` fill fields without the model. If two values match, the field stays open and the user is asked to clarify.
6. **Extract with the model.** The model submits the remaining fields through a tool named `submit_<nodeId>_data`. This turn never speaks to the user. Values that fail the [`verbatimFields` check](./flows.md#collect) are dropped.
7. **Answer any question in the message**, as described in [Questions during a flow](#questions-during-a-flow).

If local resolvers fill every field and the next reply uses `response`, the turn makes no model call.

The user only sees the node's `ask(missing, state)` text, or a default built from the field names. `instructions` on a `collect` node guides extraction and is never shown.

`onComplete` receives everything the schema returns, including optional fields that were collected.

## Pause and resume

A flow persists its position on every transition, so a crash mid-flow resumes at the last committed node. It pauses in two ways:

- **`stay` with no buffered input** — the engine saves the run and returns *awaiting user*. The next `runtime.run({ input })` re-enters at the same node. (While a flow is active, user input is buffered for the node to consume rather than appended as a free-conversation message.)
- **`ctx.approve()` / `ctx.signal()` inside an `action`** — a durable suspend; see [Durable Execution](./durable-execution.md).

## Events

A flow narrates itself through the stream: `flow-enter`, `node-enter`, `node-exit`, `flow-transition`, `flow-end`, plus `handoff` and `error`. This is what an inspector UI or SSE consumer renders as flow progress.

## Example

Collect an address, book the shipment in an `action` (gated by `verify`), then confirm in a `reply` that resets context to a summary first.

`flow-execution.ts`:

```typescript
import { openai } from '@ai-sdk/openai';
import { defineAgent, defineFlow, collect, action, reply, defineTool } from '@kuralle-agents/core';
import { z } from 'zod';

const bookShipment = defineTool({
  name: 'bookShipment',
  description: 'Book a shipment to the given address',
  input: z.object({ address: z.string() }),
  execute: async ({ address }) => ({ id: `trk_${address.length}` }),
});

const done = reply({
  id: 'done',
  // `reset_with_summary` collapses the gathering turns into a single summary
  // line before this node runs, keeping the model focused on the confirmation.
  context: 'reset_with_summary',
  instructions: 'Confirm the shipment was booked with its tracking id, then end.',
  next: () => ({ end: 'booked' }),
});

const book = action({
  id: 'book',
  // `outputSchema` gates the transition OUT of this node. It validates the
  // merged { ...state, ...data }; if it fails, runFlow holds position
  // (awaitingUser) instead of advancing to `done`.
  outputSchema: z.object({ trackingId: z.string().min(1) }),
  run: async (state, ctx) => {
    const receipt = (await ctx.tool('bookShipment', { address: state.address })) as { id: string };
    // `data` is merged into flow state on the transition, so `done` and the
    // verify check above both see `trackingId`.
    return { goto: done.id, data: { trackingId: receipt.id } };
  },
});

const getAddress = collect({
  id: 'get_address',
  schema: z.object({ address: z.string() }),
  required: ['address'],
  maxTurns: 5,
  ask: (missing) => `Which ${missing.join(' and ')} should the shipment go to?`,
  onComplete: () => book,
});

export const shippingAgent = defineAgent({
  id: 'shipping',
  instructions: 'You book shipments for customers.',
  model: openai('gpt-6-luna'),
  tools: { bookShipment },
  flows: [
    defineFlow({
      name: 'ship',
      description: 'Collect an address, book the shipment, then confirm',
      start: getAddress,
      nodes: [getAddress, book, done],
      maxOscillations: 2,
    }),
  ],
});
```

## Related

- [Flows](./flows.md) — authoring nodes and transitions.
- [Durable Execution](./durable-execution.md) — the effect log behind `action` nodes and pauses.
- [Tools](./tools.md) — wiring the tools an `action` or `reply` node calls.
