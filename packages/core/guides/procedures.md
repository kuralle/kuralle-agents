# Guarded Procedures

Define a multi-step process with a state schema, preconditions, and confirmation, using defineProcedure.

A **Guarded Procedure** is a multi-step process, such as a booking, a refund, or an intake form, that an agent completes in conversation. You declare the details to collect and the actions they lead to. The model gathers the details in any order, and Kuralle blocks each action until its rules are met.

Use a procedure when a process collects details across turns, or when an action must not run early. For a single call with no preconditions, use a [tool](./tools.md).

## Example: book a table

`table-booking.ts`:

```typescript
import { openai } from '@ai-sdk/openai';
import { createRuntime, defineAgent, defineProcedure } from '@kuralle-agents/core';
import { z } from 'zod';

const tables = [
  { day: 'friday', seats: 4 },
  { day: 'saturday', seats: 8 },
];

export const booking = defineProcedure<{ day: string; guests: number; note?: string }>({
  id: 'booking',
  description: 'Reserve a restaurant table',
  stateSchema: z.object({
    day: z.enum(['friday', 'saturday', 'sunday']),
    guests: z.number().int().min(1).max(12),
    note: z.string().optional(),
  }),
  instructions:
    'Ask for the day and the number of guests. When both are known, read them back and ask the guest to confirm. Then reserve the table. It is reserved only when the action returns a reservationId, so never say so before that.',
  actions: {
    reserve: {
      description: 'Reserve the table',
      // A rule the model cannot argue with. Return true, or the reason it is blocked.
      canRun: ({ day, guests }) =>
        tables.some((table) => table.day === day && table.seats >= (guests ?? 0)) ||
        `No table for ${guests} on ${day}. Offer another day.`,
      // The guest must have had a turn since the details last changed.
      requiresConfirmation: true,
      effect: 'non_idempotent_write',
      completesProcedure: true,
      execute: async ({ state }) => ({ reservationId: 'R-1042', ...state }),
    },
  },
});

export const host = defineAgent({
  id: 'host',
  instructions: 'You are the host of a small restaurant. Reply in the language the guest uses.',
  model: openai('gpt-6-luna'),
  procedures: [booking],
});

export const runtime = createRuntime({ agents: [host], defaultAgentId: 'host' });
```

A conversation with this agent:

| Turn | User | What Kuralle does |
|---|---|---|
| 1 | "A table for 6 on Friday" | Saves `day` and `guests`. `reserve` is blocked by `canRun`: Friday's largest table seats 4. The agent offers another day. |
| 2 | "Saturday then" | Saves the new `day`. `reserve` is blocked because the details changed in this turn. The agent reads them back. |
| 3 | "Yes please" | Nothing changed since the last reply, so `reserve` runs. |

The same rules apply in any language, because no step depends on matching words.

## Create a procedure

**Before you start:** you need a working agent. See the [Quickstart](./quickstart.md).

1. **Declare the state.** List every detail the process collects as a Zod object. Fields that are not `.optional()` are required before any action can run.

   ```typescript
   const stateSchema = z.object({
     orderId: z.string().min(1),
     reason: z.enum(['damaged', 'late', 'wrong_item']),
     note: z.string().optional(),
   });
   ```

2. **Write short instructions.** Say what to ask for and in what situation to act. Leave rules that must hold to the next two steps.

3. **Add actions.** Each action has a `description` for the model and an `execute` function that receives the validated `state`.

4. **Guard the actions.** Add `canRun` for business rules and `requiresConfirmation` when the user must review the details first.

5. **Attach the procedure to an agent** with `procedures: [returns]`.

6. **Check it.** Run a conversation that tries to act too early and confirm the action was blocked. See [Test a procedure](#test-a-procedure).

## What the model sees

Kuralle turns each procedure into tools with fixed names:

| Tool | Purpose |
|---|---|
| `<id>__update` | Save or correct fields. `null` clears a field. |
| `<id>__<action>` | Run an action. It also accepts state fields, so the model can save the last detail and act in one call. |

The system prompt lists every procedure from the first turn, with its `description` and its full `instructions`. It also tells the model to save details with `<id>__update` in the turn the user gives them, before it asks for confirmation. This part of the prompt does not change during a conversation, so providers can cache it.

An invalid value is rejected with a reason, and the valid fields in the same call are kept. While a procedure is in progress, the prompt lists its state, its missing fields, and whether each action is ready or blocked.

The procedure starts when the model first calls one of its tools. Several procedures can be in progress at once.

## How an action is checked

Each call to an action passes these checks in order. The first one that fails stops the call.

1. **Policy.** A [`Policy`](./policy.md) can deny the call.
2. **State.** Required fields must be present and match the schema.
3. **`canRun`.** Your function returns `true`, or a string that explains why the action is blocked.
4. **Confirmation.** With `requiresConfirmation`, the user must have agreed to the current details.
5. **Approval.** A policy that asks, or `needsApproval: true`, pauses the run for a person.

A call blocked by check 2, 3, or 4 returns `{ ok: false, blocked: true, reason }`. The model reads the reason and carries on with the user.

After an approval, Kuralle checks the state and `canRun` again. If the details changed while the call waited, an action with `requiresConfirmation` does not run.

### Write preconditions with `canRun`

`canRun` receives the current state and must be fast, synchronous, and free of side effects. Kuralle also calls it while it builds the prompt, when fields may still be missing.

```typescript
canRun: ({ amount }) =>
  (amount ?? 0) <= 500 || 'Refunds over $500 need a manager. Offer to transfer the customer.',
```

Write the reason as an instruction the model can act on. For a rule that needs a database or an API, check it in `execute` and return a result that explains the problem.

### Require confirmation

`requiresConfirmation: true` runs an action only after the user agreed to it. All of these must be true:

- the agent replied to the user after the details last changed,
- the user has written since the agent last spoke, and
- what they wrote agrees to this action with these details.

Only a message from the user counts. A [wake](./tools.md#know-what-started-the-turn), a run without input, and a handoff to another agent do not unlock the action. A reply counts until the agent has answered it, so an old "yes" cannot start an action later. Any change to the details needs a new confirmation.

The agent's `controlModel`, or its `model` when that is not set, decides whether the reply agrees. It works in any language and uses no word lists. It runs only when the model calls the action and the first two conditions are true. That adds one short model call, about two seconds in our tests, depending on the model. An unclear reply does not count, and if the check fails with an error, the action does not run.

If your application can deliver only part of a reply, such as a voice call where the caller interrupts, report it with [`correctTurn`](./sessions.md#when-the-user-got-less-than-the-agent-wrote). Details that the user did not hear do not count as shown.

Keep "read the details back and ask" in your instructions, because the check compares the reply with what the agent asked.

> **Caution**
>
> A model makes this decision, so it can be wrong. In our test of 59 replies in nine languages, `gpt-4.1`, `gpt-4.1-mini`, and `gpt-5.4-mini` accepted no wrong reply, and asked again for one to three clear ones. Use a capable `controlModel` for actions that move money, and add [`needsApproval`](./durable-execution.md#pause-for-approval) when a person must decide.

To decide it yourself, for example from the id of a button, set `confirmationCheck` on the runtime:

```typescript
import { checkConfirmation, createRuntime } from '@kuralle-agents/core';

const runtime = createRuntime({
  agents: [support],
  defaultAgentId: 'support',
  confirmationCheck: async (request) =>
    request.reply === `pay:${request.state.invoiceId}` || checkConfirmation(request),
});
```

In tests with a scripted model, pass a function that returns `true` or `false`.

### Check what the agent claims

A guard stops an action from running early. It does not by itself stop a model from *saying* that an action ran when it skipped the tool call. Kuralle marks waiting actions as `READY — NOT EXECUTED YET` in the volatile prompt, and provides two validators when you need runtime enforcement on the reply text:

- **`createProcedureClaimValidator({ model, procedures })`** — opt-in, zero-cost when idle. It skips the judge on turns with no pending procedure or when an action tool succeeded cleanly. When a procedure is still waiting and the model replies without calling its action, a small judge quotes any completion claim and deterministic code checks that quote against the unexecuted procedure before rewriting or blocking (fails closed by default; pass `onFalseClaim` for fixed regulatory copy).
- **`createGroundingValidator({ model, failClosed })`** — inspects tool calls (flagging blocked calls as `NOT EXECUTED`) and active procedure status alongside knowledge citations.

```typescript
import { createProcedureClaimValidator, defineAgent } from '@kuralle-agents/core';

const agent = defineAgent({
  id: 'booking-agent',
  instructions: 'Help guests book tables.',
  model: mainModel,
  procedures: [tableBooking],
  validate: [
    createProcedureClaimValidator({
      model: smallJudgeModel,
      procedures: [tableBooking],
    }),
  ],
});
```

Both validators ask a model, so they work in any language. See [Rule-based and model-based checks](./policy.md#rule-based-and-model-based-checks).

- Show confirmations in your UI from the `tool-result` event, not from the reply text.
- Test the conversation with a digression before the confirmation, using the model you will deploy.

### Classify the effect

`effect` tells Kuralle how to recover an action that was interrupted after it started and before its result was saved.

| `effect` | Use it for | After an interruption |
|---|---|---|
| `'idempotent_write'` (default) | A write that is safe to repeat | Runs again when the run is [re-entered](./durable-execution.md#recover-an-uncertain-tool-call) |
| `'non_idempotent_write'` | A payment, a booking, or a message | Stops with `UncertainEffectError` until you record the outcome |
| `'read'` | A lookup that must return fresh data | Never reuses a saved result. An interrupted read also stops with `UncertainEffectError` |

> **Caution**
>
> The default assumes the write is safe to repeat. Set `effect: 'non_idempotent_write'` on any action that is not.

`effect` does not add a confirmation step. Set `requiresConfirmation` separately.

## Finish a procedure

Set `completesProcedure: true` on the action that ends the process. After it succeeds, the procedure is no longer shown in the prompt. Its saved values remain.

> **A completed action can run again**
>
> If the model calls the action again in a later turn and nothing has changed, Kuralle can run it again. With `requiresConfirmation`, the user must agree again. Make a repeat harmless: send your service a key built from the business details, so a second identical request returns the first result.

```typescript
execute: async ({ state, toolCtx }) =>
  reservations.create({
    ...state,
    // The same guest, day, and party size is the same reservation.
    dedupeKey: `${toolCtx?.session.id}:${state.day}:${state.guests}`,
  }),
```

`toolCtx.effectKey` protects a retry of one call. A new call in a later turn gets a new key, so use a business key here.

## Read procedure state in your code

Use `readProcedureValues` with the run state, for example to show progress in your UI:

```typescript
import { readProcedureValues, type Runtime } from '@kuralle-agents/core';

export async function bookingDetails(runtime: Runtime, sessionId: string) {
  const run = await runtime.getRunStore(sessionId).getRunState(sessionId);
  return run ? readProcedureValues(run.state, 'booking') : {};
}
```

A tool can read the same values from `ctx.runState.state`.

## Test a procedure

Script the model so the test is about your rules. This one checks that the reservation does not happen in the turn that supplies the details:

```typescript
import { expect, test } from 'bun:test';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { createRuntime, defineAgent } from '@kuralle-agents/core';
import { booking } from './table-booking';

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

/** Plays back one tool call or one reply per model request. */
function scriptedModel(steps: Array<{ tool: string; input: object } | { text: string }>) {
  let index = 0;
  return new MockLanguageModelV3({
    doStream: async () => {
      const step = steps[index++];
      if (!step) throw new Error('The model was called more often than scripted');
      const stream = 'tool' in step
        ? simulateReadableStream({ chunks: [
            { type: 'tool-call' as const, toolCallId: `call-${index}`, toolName: step.tool, input: JSON.stringify(step.input) },
            { type: 'finish' as const, finishReason: { unified: 'tool-calls' as const, raw: undefined }, usage },
          ] })
        : simulateReadableStream({ chunks: [
            { type: 'text-start' as const, id: 't' },
            { type: 'text-delta' as const, id: 't', delta: step.text },
            { type: 'text-end' as const, id: 't' },
            { type: 'finish' as const, finishReason: { unified: 'stop' as const, raw: undefined }, usage },
          ] });
      return { stream };
    },
  });
}

test('a reservation waits for the guest to agree', async () => {
  const model = scriptedModel([
    { tool: 'booking__reserve', input: { day: 'saturday', guests: 6 } }, // Too early.
    { text: 'Saturday for 6. Shall I book it?' },
    { tool: 'booking__reserve', input: {} },
    { text: 'Booked.' },
  ]);
  const agent = defineAgent({ id: 'host', instructions: 'Take bookings.', model, procedures: [booking] });
  const runtime = createRuntime({
    agents: [agent],
    defaultAgentId: 'host',
    confirmationCheck: async ({ reply }) => reply === 'Yes', // The script has no model to judge the reply.
  });

  const first = await runtime.runOnce({ sessionId: 's1', input: 'Saturday for 6' });
  expect(first.toolResults[0]?.result).toMatchObject({ ok: false, blocked: true });

  const second = await runtime.runOnce({ sessionId: 's1', input: 'Yes' });
  expect(second.toolResults[0]?.result).toMatchObject({ reservationId: 'R-1042' });
});
```

Then run a few conversations with your real model to check that the instructions work. `simulateConversation` from `@kuralle-agents/core` does this with a simulated customer.

## Reference

### `defineProcedure`

| Field | Type | Description |
|---|---|---|
| `id` | `string` | Required. Letters, digits, `_`, and `-`. Used as the tool prefix. |
| `description` | `string` | Required. One line that tells the model when to use the procedure. |
| `stateSchema` | `z.ZodObject` | Required. The details to collect. |
| `required` | `string[]` | Fields needed before an action can run. Defaults to every field that is not optional and has no default. |
| `instructions` | `string` | Required. Added to the prompt while the procedure is in progress. |
| `actions` | `Record<string, GuardedAction>` | Required. The actions, by name. |

### `GuardedAction`

| Field | Type | Default | Description |
|---|---|---|---|
| `description` | `string` | Required | What the action does, for the model. |
| `execute` | `({ state, input, toolCtx }) => Promise<unknown>` | Required | Runs after all checks pass. |
| `input` | `z.ZodObject` | None | Extra arguments that are not part of the state. |
| `canRun` | `(state) => true \| string` | None | Precondition. A string blocks the action. |
| `requiresConfirmation` | `boolean` | `false` | Wait until the user agrees to the current details. |
| `effect` | `'read' \| 'idempotent_write' \| 'non_idempotent_write'` | `'idempotent_write'` | How to recover an interrupted call. |
| `needsApproval` | `boolean` | `false` | Pause for a person first. |
| `completesProcedure` | `boolean` | `false` | End the procedure when the action succeeds. |

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| The agent asks to confirm again and again | The model sends a changed field with each call, which resets the latch | Tell it to call the action without fields when nothing has changed |
| The action never runs and no tool call appears | The model does not connect the request with the procedure | Make `description` specific, such as "Return a delivered order" |
| A value is always rejected | The schema expects a format the model does not know | Put the format in `.describe()` on the field |
| The agent asks for confirmation twice | The model read the details back before it saved them, so saving them counts as a change | Expect one extra question. The action still runs after the next reply |
| The agent says it is done, but nothing happened | The model replied without calling the action | See [Check what the agent claims](#check-what-the-agent-claims) |
| The turn ends before the action runs | The turn used all its model steps | Raise `limits.maxSteps` (default 5) on the agent |

## Related

- [Conversational Harness](./conversational-harness.md) — why only actions are gated.
- [Tool Policy](./policy.md) — rules that apply to every tool.
- [Durable Execution](./durable-execution.md) — approvals and recovery.
- [Upgrade to 0.29](https://agents.kuralle.com/upgrade-0-29/) — replace flows with procedures.
