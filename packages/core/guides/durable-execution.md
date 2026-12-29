# Durable Execution

Prevent repeated side effects, recover interrupted tool calls, and pause a conversation for approval.

Kuralle saves which tools the model asked for, and a record of each side effect before it runs and again when it finishes. When a turn is retried or resumed, Kuralle follows the saved calls instead of asking the model again, and a finished effect returns its saved result instead of running again.

This gives you two guarantees:

- **No silent repeats.** A tool that finished is not called again within the same run. A tool that may or may not have finished stops the run with `UncertainEffectError` so you can check the outcome first.
- **Durable pauses.** A run can wait for a person's approval, then continue later, including in another process.

Kuralle records every tool and every [procedure](./procedures.md) action automatically. Read this page when a tool changes data in another system, when a person must approve a call, or when you run more than one server process.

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

A tool with `replay: false` never reuses a saved result, so it runs again when its turn continues after a crash. An unfinished earlier call still raises `UncertainEffectError`, even with `retryPending: true`.

### Choose the right recovery setting

| Tool | Setting |
|---|---|
| Reads data | `retryPending: true` |
| Writes to a service that deduplicates by key | Forward `ctx.effectKey` to the service and set `retryPending: true` |
| Writes to a service without idempotency support | Leave `retryPending` unset and [recover the call yourself](#recover-an-uncertain-tool-call) |

Procedure actions set this through [`effect`](./procedures.md#classify-the-effect) instead.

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

**Purpose:** get a conversation working again after a turn failed with `UncertainEffectError`, without repeating the side effect.

**When to use it:** `await handle` threw `UncertainEffectError`. Until you finish, every new message in that session throws the same error. Kuralle does this so that the only record of a possible side effect is not lost.

**Before you start:** you need the `sessionId`, access to the runtime, and a way to look up the operation in the remote service.

1. Read `toolName` and `effectKey` from the error. A conversation's run id is its session id.

2. Decide whether the call is safe to repeat.
   - **Safe** (`retryPending: true`, or a procedure action with `effect: 'idempotent_write'`): re-enter the run with `runtime.run({ sessionId, runId: sessionId })`. The interrupted call runs again with the same key. You are done.
   - **Not safe:** continue with step 3.

3. Look up the operation in the remote service by `effectKey`, or by a business id such as the order number.

4. If the operation did not happen, either perform it once yourself with the same key, or record it as failed in step 5.

5. Save the outcome with `finalizeStep`. Use the same result shape the tool returns.

6. Send the user's next message, or continue the interrupted turn with `runtime.run({ sessionId })`. The model reads the outcome you saved as the result of its call.

```typescript
import { UncertainEffectError, type Runtime } from '@kuralle-agents/core';

interface Charge {
  chargeId: string;
}

/** Records the real outcome of an interrupted charge, for the model to read in the next turn. */
export async function settleCharge(
  runtime: Runtime,
  sessionId: string,
  error: UncertainEffectError,
  findCharge: (effectKey: string) => Promise<Charge | undefined>,
): Promise<void> {
  const charge = await findCharge(error.effectKey);
  await runtime.getRunStore(sessionId).finalizeStep(
    sessionId,
    error.effectKey,
    charge
      ? { status: 'finished', result: charge, finishedAt: Date.now() }
      : {
          status: 'error',
          error: { name: 'ChargeNotFound', message: 'The charge did not go through. Ask before trying again.' },
          finishedAt: Date.now(),
        },
  );
}
```

**Expected result:** the next `runtime.run({ sessionId, input })` completes, and the tool is not called for the old operation.

**If it does not work:**

- **The same error returns.** The step is still `running`. Check that you passed the `effectKey` from this error, not from an earlier one.
- **`StepNotFoundError`.** You are using a different run store from the one the runtime uses. Call `runtime.getRunStore(sessionId)`.
- **`findCharge` cannot tell.** Do not guess. Leave the step as it is and send the case to a person.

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

- **Redelivery after a reply.** The message does not run again. For the most recent completed message, `await handle` returns the original text without streaming it.
- **Redelivery without a reply.** If the first attempt failed or its process stopped, the same key continues that turn and returns the reply. The user message is not added again. The model is not asked again for tool calls it already made, and those that finished are not repeated. A tool call that [may or may not have finished](#recover-an-uncertain-tool-call) still stops the turn with `UncertainEffectError`.
- **Different content.** Reusing the key of the latest message for another request throws.
- **Correction.** `supersedes` stops the pending turn with that key in the same session and for the same user. It needs a new `idempotencyKey` and applies to user messages, not to approval decisions.

A [wake turn](./tools.md#know-what-started-the-turn) takes an `idempotencyKey` too, such as the id of the scheduled reminder or webhook event, and the same rules apply. A retry must send the same `reason` and `payload`, so do not put a value that changes between attempts in the payload.

```typescript
const handle = runtime.run({
  sessionId,
  wake: { reason: 'payment reminder', payload: { loanId: 'L1' } },
  idempotencyKey: 'reminder-2026-01-05-L1',
});
```

The key stops the turn from running twice. It does not stop your own code from sending the returned reply twice, so make that send safe to repeat as well.

A newer message, or a new wake, replaces an older message that never got a reply. The agent then answers the whole conversation in the new turn. It can see the tool calls the older turn made and their results, so it knows what was already done.

Retry a message on the process that owns its session. A retry on a second process, while the first is still working, starts the turn twice. See [Choose storage and route sessions](#choose-storage-and-route-sessions).

A correction cannot undo a remote write that has already happened. A tool that already started finishes, and the corrected turn reads its result. See [Let the user interrupt](./tools.md#let-the-user-interrupt).

## Keep tools safe to replay

A turn that continues after a crash repeats the model's saved calls and reads each finished result from the journal. Only the model's next step is new. When a tool pauses for an approval inside `execute`, the tool runs again from the start after the decision. These rules keep that safe:

- Use `ctx.now()` and `ctx.uuid()` inside a tool when the value affects what you send to another service. They are recorded, while `Date.now()` and `crypto.randomUUID()` are not.
- Put retries for temporary failures inside `execute`. A saved error is replayed, not retried.
- Call another tool from `execute` with `ctx.tool(name, args)`. The inner call gets its own journal entry.

### Idempotency keys

By default, a tool call's key is a hash of the current turn, the call's position in it, the tool name, and its arguments. The tool receives it as `ctx.effectKey`.

Override the key with `idempotencyKey: (args) => string` on `defineTool` when the model could ask twice for one operation, for example with a differently worded note. Return a value that identifies the business operation, such as an order id. Two calls with the same key in a turn count as the same call.

Each new user message starts a new scope, so asking for the same thing again runs the tool again. To make repeats harmless across turns, send your service a key built from the business details. See [Finish a procedure](./procedures.md#finish-a-procedure).

### Parallel tool calls

Use `Promise.all` inside `execute` to call several tools at once. Each call gets its own place in the journal:

```typescript
const [inventory, shipping, tax] = await Promise.all([
  ctx.tool('lookup_inventory', { sku }),
  ctx.tool('quote_shipping', { address, sku }),
  ctx.tool('calculate_tax', { address, price }),
]);
```

## Pause and resume

A tool or procedure action with `needsApproval: true` pauses the conversation before `execute` runs. So does a [`Policy`](./policy.md) that returns `ask`. Kuralle saves the run, sets its status to `paused`, emits a `paused` event, and ends the turn.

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
const run = await runtime.getRun(sessionId, sessionId); // The run id is the session id.
const pending = run?.waitingFor;
if (!pending) throw new Error('This run is not waiting for a decision');

await runtime.run({
  sessionId,
  signalDelivery: {
    signalId: 'decision-123', // Unique per decision. A repeat is ignored.
    requestId: pending.requestId,
    name: pending.signalName,
    decision: 'approve', // or 'deny'
    actor: { id: 'supervisor-42', type: 'user' }, // From your authentication.
  },
});
```

An approval has no deadline. The conversation waits until you deliver a decision.

A turn can need more than one approval. After you deliver a decision, check whether the run is `paused` again, and deliver the next decision with the new `requestId`.

The user can write while the call waits. The model then sees that the call waits and what the turn already did. When you approve, only that call runs. If another tool made the call inside `execute`, that outer tool does not continue after the user has written, so the model decides what to do next.

> **Caution**
>
> Set `actor` from your own authentication, never from the request body. The HTTP route `POST /api/chat/resume` does this through `resolveSignalActor`. See [Deployment](./deployment.md#resume-a-paused-run).

`needsApproval: true` covers the simple case. For allowlists or thresholds that depend on arguments, see [Tool Policy](./policy.md).

### When approval is denied

A denied tool never runs. The model receives this result and the turn continues, so the agent can tell the user:

```json
{ "__denied": true, "toolName": "issue_refund", "deniedBy": "supervisor",
  "message": "The \"issue_refund\" action was not approved by supervisor. Tell the user it was declined; do not retry it." }
```

No error event is emitted. If your own tool code made the call with `ctx.tool`, it throws `ToolApprovalDeniedError` instead.

### Example: approve a refund

The agent collects the order and amount, then waits for a supervisor before it issues the refund.

`refund-approval.ts`:

```typescript
import { openai } from '@ai-sdk/openai';
import { createRuntime, defineAgent, defineProcedure } from '@kuralle-agents/core';
import { z } from 'zod';

const refund = defineProcedure<{ orderId: string; amount: number }>({
  id: 'refund',
  description: 'Refund a customer order',
  stateSchema: z.object({
    orderId: z.string().min(1),
    amount: z.number().positive(),
  }),
  instructions: 'Ask for the order id and the refund amount, then issue the refund.',
  actions: {
    issue: {
      description: 'Issue the refund',
      // The run pauses here until a person approves or denies the call.
      needsApproval: true,
      effect: 'non_idempotent_write',
      completesProcedure: true,
      execute: async ({ state }) => ({ refunded: state.amount, orderId: state.orderId }),
    },
  },
});

const agent = defineAgent({
  id: 'refunds',
  instructions: 'You process customer refund requests.',
  model: openai('gpt-6-luna'),
  procedures: [refund],
});

export const runtime = createRuntime({ agents: [agent], defaultAgentId: 'refunds' });

/** Call this from your own authenticated approval screen. */
export async function decide(sessionId: string, decision: 'approve' | 'deny', approverId: string) {
  // A conversation has one run, and its id is the session id.
  const run = await runtime.getRun(sessionId, sessionId);
  const pending = run?.waitingFor;
  if (!pending) throw new Error('This conversation is not waiting for a decision');

  return runtime.run({
    sessionId,
    signalDelivery: {
      signalId: crypto.randomUUID(),
      requestId: pending.requestId,
      name: pending.signalName,
      decision,
      actor: { id: approverId, type: 'user' },
    },
  });
}
```

## Wait for an external event

To react to something outside the conversation, such as a payment confirmed by a webhook, let the turn end and wake the agent when the event arrives:

```typescript
export async function onPaymentConfirmed(sessionId: string, eventId: string, orderId: string) {
  await runtime.run({
    sessionId,
    wake: { reason: 'payment confirmed', payload: { orderId } },
    idempotencyKey: eventId, // A repeated webhook does not run the turn again.
  });
}
```

Verify the webhook before you call `runtime.run`. If the first attempt failed, a repeated webhook continues that turn. See [Retry and correct user messages](#retry-and-correct-user-messages). The agent speaks first in this turn, so send its reply through your channel. Give the agent a tool that reads the payment status, and do not treat the wake note as proof of payment.

## Recover conversations after a crash

An open run holds an **execution lease** that lasts 30 seconds by default. Kuralle renews it when it saves the run, and about every 10 seconds while the turn waits for a model or a tool, so a slow turn keeps its lease. It clears the lease when the turn closes. An expired lease on a `running` run means its process probably crashed. Between turns a run is `idle`, so recovery leaves it alone. Use these functions:

| Function | What it does |
|---|---|
| `recoverOrphanedRuns(runtime, opts?)` | Re-enters `running` runs whose lease has expired, and returns their replies; skips live leases. Throws an `AggregateError` if any run fails, including runs with an [uncertain tool call](#recover-an-uncertain-tool-call) |
| `sweepDeadlines(runtime, opts?)` | Denies `paused` runs whose `waitingFor.deadline` has passed. Approvals have no deadline, so it skips them |
| `startRunSweeper(scheduler, opts?)` | Enqueues the recurring sweep job; pair it with `createSweepJobRunner(runtime, opts?)` as that scheduler's executor, which runs both sweeps on each tick |

To change the lease time, set `runLeaseTtlMs` on `createRuntime`. A shorter lease lets recovery start sooner after a crash, but writes to the store more often. Renewal needs the event loop, so a tool that blocks it for longer than the lease can still lose the run. A tool that never returns keeps its lease, so set [`timeoutMs`](./tools.md) on calls that can hang.

### Send the recovered reply

A recovered turn has no caller waiting for it, so you must send its reply. Pass `onRecovered`, which runs once for each recovered run:

```typescript
import { recoverOrphanedRuns } from '@kuralle-agents/core';

const report = await recoverOrphanedRuns(runtime, {
  onRecovered: async ({ ref, result }) => {
    if (result.text) await sendToCustomer(ref.sessionId, result.text);
  },
});

report.outcomes; // The same { ref, result } entries.
report.recovered; // Only the run references.
```

If `onRecovered` throws, that run counts as a failure in the `AggregateError`. The reply is already saved in the conversation, so a later sweep does not produce it again. Make your sender retry.

`sweepDeadlines` takes `onDelivered` with the same entry. `createSweepJobRunner(runtime, { onRecovered, onDelivered })` passes both to the scheduled sweep.

On Cloudflare, `KuralleAgent` does this for you: `startRunSweeper()` saves each reply to the chat and sends it to connected clients. Override `onSweptReply` to send it through another channel.

### Give a recovered run its instructions and lock

The options you pass to `runtime.run` belong to the process that stopped. Kuralle saves the [wake](./tools.md#know-what-started-the-turn) and the last `callerInstructions` with the run, but it cannot refresh them. Use two optional hooks to treat a recovered run like any other turn. `recoverOrphanedRuns`, `sweepDeadlines`, and `createSweepJobRunner` all accept them:

```typescript
import { createSweepJobRunner } from '@kuralle-agents/core';

const runSweep = createSweepJobRunner(runtime, {
  runOptions: async (ref) => ({
    callerInstructions: await loadInstructions(ref.sessionId),
  }),
  aroundRun: (ref, run) => withSessionLock(ref.sessionId, run),
  onRecovered: async ({ ref, result }) => {
    if (result.text) await sendToCustomer(ref.sessionId, result.text);
  },
});
```

| Hook | What it does |
|---|---|
| `runOptions(ref)` | Returns `callerInstructions`, `userId`, `deployment`, or `abortSignal` for this run. It is called inside `aroundRun`, just before the run continues |
| `aroundRun(ref, run)` | Wraps the run and the delivery of its reply. Take your lock, then call `run()` |

- **After the lock:** `run()` reads the run again. If another process finished it while you waited, nothing happens, and `recoverOrphanedRuns` counts it in `skippedLive`.
- **Lock not available:** return without calling `run()`. The run stays as it is for a later sweep.
- **Same lock in `onRecovered` or `onDelivered`:** do not take it again. These callbacks run while you hold it.
- **Errors:** let errors from `run()` pass through, so the sweep can report them.

`createSweepJobRunner` runs the deadline sweep and schedules the next tick even when a recovery fails. `onError` is called at most once per tick, with one `AggregateError` if both sweeps failed.

Run **one sweeper per run store**, unless `aroundRun` holds a lock that all your processes use, including for normal turns. Kuralle's own run locks work only inside one process, so without a shared lock two sweepers can recover the same run at once.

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

### When another process takes over a run

A process that is frozen for longer than its lease can lose the run to a sweep, and then wake up. From that moment it cannot start another tool, save the run, or send its reply: the turn rejects with `RunLeaseLostError`. The process that took over sends the reply, so log this error and do not retry the turn. A tool that was already running is not stopped, and its outcome is still saved.

The new process takes the run before it reads what the old one did, so it sees every tool that started. If a tool is still running, a new message throws `UncertainEffectError` and leaves the run with the old process, which can finish the tool and reply.

The run stores that ship with Kuralle check the lease and write in one step. If you write your own `RunStore`, honor the `guard` argument of `appendStep`, `finalizeStep`, and `putRunState`, and set `guardsWrites = true`. Without it, Kuralle checks just before each write, which leaves a short gap. `putRunState` and `initRun` must also throw `StaleWriteError` when the run was saved since it was read. `runRunStoreContract` from `@kuralle-agents/core/runtime/durable/testing` tests this.

If two processes receive a message for the same session at the same moment, both messages stay in the conversation, and the turn that started later stops the other one. Route a session to one process if both must be answered.

The journal keeps the steps of the current message. Kuralle removes older steps when the next message starts.

## Related

- [Tools](./tools.md) — define tools and their recovery settings.
- [Guarded Procedures](./procedures.md) — preconditions, confirmation, and effect classes.
- [Tool Policy](./policy.md) — ask for approval based on a call's arguments.
- [Sessions & State](./sessions.md) — the backend that persists the run log.
