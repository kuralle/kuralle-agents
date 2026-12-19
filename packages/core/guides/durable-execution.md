# Durable Execution

Prevent repeated side effects, recover interrupted tool calls, and pause runs for approval.

Kuralle saves a record of each side effect before it runs and again when it finishes. When a run is retried or resumed, a finished effect returns its saved result instead of running again.

This gives you two guarantees:

- **No silent repeats.** A tool that finished is not called again within the same run. A tool that may or may not have finished stops the run with `UncertainEffectError` so you can check the outcome first.
- **Durable pauses.** A run can wait for a human approval or an external signal, then continue later, including in another process.

> **Note**
>
> Every tool in an agent's `tools` is recorded automatically. You need the rules on this page when you write `action` nodes, call remote services that change data, or run more than one server process.

## What happens when a tool is called twice

Kuralle looks up the call in the run's journal and acts on the saved step:

```mermaid
flowchart TD
  accTitle: How Kuralle handles a tool call
  accDescr: A new call runs the tool. A finished step returns its saved result, a failed step throws its saved error, and an unfinished step runs again only when retryPending is true.
  call[Tool call] --> lookup{Saved step?}
  lookup -->|None| run[Save the intent, run the tool, save the outcome]
  lookup -->|finished| result[Return the saved result]
  lookup -->|error| error[Throw the saved error]
  lookup -->|running| safe{retryPending: true?}
  safe -->|Yes| again[Run the tool again with the same key]
  safe -->|No| uncertain[Throw UncertainEffectError]
```

| Saved step | What Kuralle does |
|---|---|
| None | Saves the intent, runs the tool, then saves the outcome |
| `finished` | Returns the saved result |
| `error` | Throws the saved error; the tool does not get a second attempt |
| `running` | Throws `UncertainEffectError`, unless the tool sets `retryPending: true` |

A `running` step means the process stopped, or the journal write failed, after the tool started. The remote service may already have accepted the change, so Kuralle does not guess.

A tool with `replay: false` runs on every call and never reuses a saved result. An unfinished earlier call still raises `UncertainEffectError`.

### Choose the right recovery setting

| Tool | Setting |
|---|---|
| Reads data | `retryPending: true` |
| Writes to a service that deduplicates by key | Forward `ctx.effectKey` to the service and set `retryPending: true` |
| Writes to a service without idempotency support | Leave `retryPending` unset and [recover the call yourself](#recover-an-uncertain-tool-call) |

```typescript
import { defineTool } from '@kuralle-agents/core';
import { z } from 'zod';

const chargeCard = defineTool({
  name: 'charge_card',
  description: 'Charge the card on file for an order',
  input: z.object({ orderId: z.string(), amountCents: z.number().int().positive() }),
  // Safe only because the payment API deduplicates on Idempotency-Key.
  retryPending: true,
  execute: async (input, ctx) => {
    if (!ctx?.effectKey) throw new Error('charge_card needs an effect key');
    const response = await fetch('https://payments.example.com/charges', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': ctx.effectKey },
      body: JSON.stringify(input),
      signal: ctx.abortSignal,
    });
    if (!response.ok) throw new Error(`Payment failed with status ${response.status}`);
    return (await response.json()) as { chargeId: string };
  },
});
```

## Recover an uncertain tool call

Use this procedure when a turn rejects with `UncertainEffectError`. It applies to conversation runs and flow runs. You need access to the runtime's run store and to the remote service the tool called.

1. Read `toolName` and `effectKey` from the error, and the run id from `handle.runId`.
2. Look up the operation in the remote service by `effectKey`, or by a business id such as the order number.
3. If the operation happened, save its result on the step. Use the same shape the tool returns.
4. If it did not happen, perform it once yourself with the same key, then save that result.
5. Continue the run. Re-enter a flow run with `runtime.run({ sessionId, runId })`. In a conversation run, the user's next message opens normally, but the model does not see the recovered result. Tell the user the outcome yourself, or pass it in `callerInstructions`.

```typescript
import { UncertainEffectError, type Runtime } from '@kuralle-agents/core';

interface Charge {
  chargeId: string;
}

export async function checkoutSafely(
  runtime: Runtime,
  sessionId: string,
  findCharge: (effectKey: string) => Promise<Charge | undefined>,
) {
  const handle = runtime.run({ sessionId, kind: 'flow', flowName: 'checkout', input: 'Pay now' });

  try {
    return await handle;
  } catch (error) {
    if (!(error instanceof UncertainEffectError)) throw error;

    const charge = await findCharge(error.effectKey);
    if (!charge) throw error; // Nothing confirmed. Send this to an operator.

    const runId = await handle.runId;
    await runtime.getRunStore(sessionId).finalizeStep(runId, error.effectKey, {
      status: 'finished',
      result: charge,
      finishedAt: Date.now(),
    });
    return await runtime.run({ sessionId, runId });
  }
}
```

**Expected result:** the run continues from the saved result and the tool is not called again.

**If it does not work:**

- **The same error returns.** The step is still `running`. Check that you passed the `runId` from the handle and the `effectKey` from the error.
- **`StepNotFoundError`.** You are using a different run store from the one the runtime uses. Call `runtime.getRunStore(sessionId)`.
- **The user's next message also fails.** This is expected until the step is saved. Kuralle will not discard the only record of a possible side effect.

Saving the step with `status: 'error'` abandons the operation. A flow `action` that replays it receives the error.

## Retry and correct user messages

Give each inbound message an `idempotencyKey`, such as the channel's message id:

```typescript
runtime.run({ sessionId, userId, input: 'Book Tuesday', idempotencyKey: 'msg-1' });

// The channel redelivers the same message: same key, same content.
runtime.run({ sessionId, userId, input: 'Book Tuesday', idempotencyKey: 'msg-1' });

// The user corrects themselves while the first turn is still running.
runtime.run({
  sessionId,
  userId,
  input: 'Sorry, Wednesday',
  idempotencyKey: 'msg-2',
  supersedes: 'msg-1',
});
```

- **Redelivery.** An accepted message does not run twice. For the most recent completed message, `await handle` returns the original text again without streaming it. Reusing that key for different content throws.
- **Correction.** `supersedes` stops the pending turn with that key in the same session and for the same user. It needs a new `idempotencyKey` and applies to conversation messages, not to signals or flow runs.

A correction cannot undo a remote write that has already happened. Set `interruptible: false` on a write that should finish even when the user changes their mind. Its `timeoutMs` still applies.

## Write action nodes that replay correctly

Inside an `action` node, `ctx` provides these recorded operations:

| Operation | Purpose |
|---|---|
| `ctx.tool(name, args)` | Run a tool |
| `ctx.approve(request)` | Wait for a human decision |
| `ctx.signal(name)` | Wait for an external event |
| `ctx.now()` | Read the clock |
| `ctx.uuid()` | Generate an id |

> **Caution**
>
> **Effects must run in the same order on every replay.** Do not branch on `Date.now()`, `Math.random()`, or an unrecorded read. Use `ctx.now()` and `ctx.uuid()`, and put external reads in a tool.

Saved errors are replayed too. Put retries for temporary failures inside the tool's `execute`.

### Idempotency keys

By default, a tool call's key is a hash of the run, the call's position in that run, the tool name, and its arguments. The tool receives it as `ctx.effectKey`.

Override the key with `idempotencyKey: (args) => string` on `defineTool` when the arguments include a value that changes between attempts, such as a nonce. Return a value that identifies one business operation, such as an order id. Two calls with the same key in a run count as the same call.

Each new user message outside a flow starts a new scope, so asking for the same thing again runs the tool again. Messages that continue an active flow stay in the same scope.

### Parallel tool calls

Use `Promise.all` in an `action` node. Each call gets its own place in the journal:

```typescript
const [inventory, shipping, tax] = await Promise.all([
  ctx.tool('lookup_inventory', { sku }),
  ctx.tool('quote_shipping', { address, sku }),
  ctx.tool('calculate_tax', { address, price }),
]);
```

If you pass explicit `callsite` and `index` options, reserve the callsites first with `ctx.reserveCallsites(count)` and use distinct indices.

## Pause and resume

`ctx.approve()` and `ctx.signal()` save the run, set its status to `paused`, emit a `paused` event, and end the turn. A tool with `needsApproval: true` pauses the same way before its `execute` runs, whether the model or an `action` node called it.

```mermaid
sequenceDiagram
  accTitle: Approval pause and resume
  accDescr: A turn pauses for approval and ends. After a person decides, your application delivers the decision and the run continues.
  participant App as Your application
  participant Kuralle
  participant Person as Approver
  App->>Kuralle: run(input)
  Kuralle-->>App: paused event with the request id
  App->>Person: Ask for a decision
  Person-->>App: Approve or deny
  App->>Kuralle: run(signalDelivery)
  Kuralle-->>App: Continue the run
```

Read the pending request, then deliver the decision:

```typescript
const run = await runtime.getRun(runId, sessionId);
const pending = run?.waitingFor;
if (!pending) throw new Error('This run is not waiting for a decision');

await runtime.run({
  sessionId,
  runId,
  signalDelivery: {
    signalId: 'decision-123', // Unique per decision. A repeat is ignored.
    requestId: pending.requestId,
    name: pending.signalName,
    decision: 'approve', // or 'deny'
    actor: { id: 'supervisor-42', type: 'user' }, // From your authentication.
  },
});
```

An approval takes `decision` and no `payload`. A custom `ctx.signal()` takes `payload` and no `decision`; the payload must match the signal's schema.

> **Caution**
>
> Set `actor` from your own authentication, never from the request body. The HTTP route `POST /api/chat/resume` does this through `resolveSignalActor`. See [Deployment](./deployment.md#resume-a-paused-run).

`needsApproval: true` covers the simple case. For allowlists or thresholds that depend on arguments, see [Tool Policy](./policy.md).

### When approval is denied

A denied tool never runs. What happens next depends on who called it.

**The model called it.** The model receives this result and the turn continues:

```json
{ "__denied": true, "toolName": "issue_refund", "deniedBy": "supervisor",
  "message": "The \"issue_refund\" action was not approved by supervisor. Tell the user it was declined; do not retry it." }
```

The agent can then tell the user the request was declined. No error event is emitted.

**A flow `action` node called it.** `ctx.tool` throws `ToolApprovalDeniedError`. Catch it, or ask first and choose the next step yourself:

```typescript
const decision = await ctx.approve({ title: 'Approve refund' });
if (!decision.approved) return { handoff: 'human', reason: 'declined' };
```

## Durable flow runs

Every session has one **conversation run**, opened by a plain `runtime.run({ input, sessionId })`. A **flow run** executes one flow separately, with its own id and journal. Start one with `kind: 'flow'`:

```typescript
const handle = runtime.run({
  sessionId,
  kind: 'flow',
  flowName: 'refund',
  input: 'Refund order #814 to the original card.',
});
const runId = await handle.runId;
```

`handle.runId` resolves when the run opens, before the turn finishes. Save it so you can resume even if the turn throws. Later calls name the run:

```typescript
runtime.run({ sessionId, runId });                  // re-enter (e.g. after a crash)
runtime.run({ sessionId, runId, signalDelivery });  // resolve its pending approval
await runtime.getRun(runId, sessionId);             // status, activeFlow, activeNode, waitingFor
```

An unknown `runId`, or one from another session, throws. A `runId` always resumes and takes priority over `kind`. `flowName` applies only when the run is created.

A run records a digest of the flow it started with. If the definition changes before the run resumes, Kuralle throws `FlowDriftError` (with `recovery: ['restart', 'abandon']`) instead of running a different graph. See [Dynamic Flows](./dynamic-flows.md#durability-parked-runs-pin-their-digest).

### Leases, crash recovery, and deadline sweeps

An open run holds an **execution lease** that lasts 30 seconds by default. Kuralle renews it when it saves the run and clears it when the turn closes. An expired lease on a `running` run means its process probably crashed. Between turns a conversation run is `idle`, and a flow run becomes `finished` when its flow ends, so the sweep leaves both alone. Use these functions to recover runs:

| Function | What it does |
|---|---|
| `recoverOrphanedRuns(runtime)` | Re-enters `running` runs whose lease has expired; skips live leases. Throws an `AggregateError` if any run fails, including runs with an [uncertain tool call](#recover-an-uncertain-tool-call) |
| `sweepDeadlines(runtime)` | Delivers a structured deny (`reason: 'deadline-expired'`) to `paused` runs whose `waitingFor.deadline` has passed |
| `startRunSweeper(scheduler, opts?)` | Enqueues the recurring sweep job; pair it with `createSweepJobRunner(runtime)` as that scheduler's executor, which runs both sweeps on each tick |

Run **exactly one sweeper per run store**. Run locks work only inside one process, so two sweepers can recover the same run at once.

For a complete example, see [`e2e-kill-resume`](https://github.com/kuralle/kuralle-agents/tree/main/packages/hono-server/examples/e2e-kill-resume). It stops a Postgres-backed server during a flow, restarts it, and resumes the same run.

## Example: a refund flow with an approval gate

The flow collects an amount, pauses for a supervisor's decision, and runs the refund tool after approval.

`approval-flow.ts`:

```typescript
import { openai } from '@ai-sdk/openai';
import { defineAgent, defineFlow, action, collect, reply, defineTool } from '@kuralle-agents/core';
import { z } from 'zod';

const processRefund = defineTool({
  name: 'processRefund',
  description: 'Issue a refund to the customer',
  input: z.object({ amount: z.number() }),
  execute: async ({ amount }) => ({ refunded: amount }),
});

const confirmed = reply({
  id: 'confirmed',
  instructions: 'Tell the customer the refund was approved and processed, then end.',
  next: () => ({ end: 'refunded' }),
});

const declined = reply({
  id: 'declined',
  instructions: 'Tell the customer the refund was declined by a supervisor, then end.',
  next: () => ({ end: 'declined' }),
});

// An `action` node runs no model turn. It pauses for human approval — a durable
// signal that survives a process restart — then runs the refund tool.
const issueRefund = action({
  id: 'issue_refund',
  run: async (state, ctx) => {
    const amount = Number(state.amount);

    // Suspends the run: status -> 'paused', a SuspendError unwinds the turn,
    // and the run is persisted. It resumes only when an `__approval` signal is
    // delivered via runtime.run({ signalDelivery }).
    const decision = await ctx.approve({
      title: `Approve $${amount} refund?`,
      description: `Customer requested a refund of $${amount}.`,
    });

    if (!decision.approved) {
      return declined;
    }

    // Once this call finishes, a resumed run reuses its saved result. If the
    // process stops mid-call, the run throws UncertainEffectError instead of
    // refunding again.
    const receipt = await ctx.tool('processRefund', { amount });
    return { goto: confirmed.id, data: { receipt } };
  },
});

const collectAmount = collect({
  id: 'collect_amount',
  schema: z.object({ amount: z.number() }),
  required: ['amount'],
  ask: (missing) => `What ${missing.join(' and ')} should the refund be for?`,
  onComplete: () => issueRefund,
});

export const refundAgent = defineAgent({
  id: 'refunds',
  instructions: 'You process customer refund requests.',
  model: openai('gpt-6-luna'),
  tools: { processRefund },
  flows: [
    defineFlow({
      name: 'refund',
      description: 'Collect a refund amount, get supervisor approval, then refund',
      start: collectAmount,
      nodes: [collectAmount, issueRefund, confirmed, declined],
    }),
  ],
});
```

## Choose storage and route sessions

Run state and the journal are saved inside the session by default, so they use the [session store](./sessions.md) you configured. To keep the journal separately, pass `runStore`: `PostgresRunStore` from `@kuralle-agents/postgres-store`, or `SqlRunStore` from `@kuralle-agents/cf-agent`.

| Host | Who serializes turns for a session | What you must do |
|---|---|---|
| Cloudflare Durable Objects | The Durable Object | Route each tenant and thread to one object |
| One Node.js process, one runtime | The runtime | Nothing |
| One Node.js process, several runtimes | A shared `TurnCoordinator` | Pass the same instance to each runtime |
| Several Node.js processes | Your load balancer or queue | Route each session to one process at a time |

```typescript
import { TurnCoordinator, createRuntime, type HarnessConfig } from '@kuralle-agents/core';

const coordinator = new TurnCoordinator();

export const runtimeFor = (config: HarnessConfig) => createRuntime({ ...config, coordinator });
```

Redis and Postgres stores reject stale writes with `StaleWriteError`. That protects saved state, but it does not stop two processes from calling a remote service at the same time.

The journal keeps the steps of the current scope. Kuralle removes older conversation steps when a new message starts outside a flow. Long-running flows keep their steps until they end.

## Related

- [Tools](./tools.md) — define tools and their recovery settings.
- [Flow Execution Model](./flow-execution.md) — `action` nodes, where you call `ctx.approve` / `ctx.tool` directly.
- [Dynamic Flows](./dynamic-flows.md) — JSON flow definitions, versioning, and the digest a flow run pins.
- [Sessions & State](./sessions.md) — the backend that persists the run log.
