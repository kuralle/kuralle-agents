# Conversational Harness

How Kuralle divides work between the model and code, what happens in one turn, and which guarantees hold when the model is wrong.

The conversational harness is the part of Kuralle that runs around the model. The model talks to the user and proposes tool calls. The harness decides whether each call may run, records it, and saves the conversation.

This page explains the design. To build something, start with the [Quickstart](./quickstart.md) or [Guarded Procedures](./procedures.md).

## Who decides what

| Decision | Made by |
|---|---|
| What to say, in which language | The model |
| Which field the user just gave or corrected | The model, by calling a tool |
| Whether a field value is valid | Your Zod schema |
| Whether a business action may run | `canRun`, the confirmation latch, and `Policy` |
| Whether a finished side effect runs again after a retry | The run journal |
| Which agent owns the conversation | Routes and handoffs, checked against the agents you declared |

A rule in a prompt is a request. A rule in the right-hand column of code is checked on every call, so it holds when the model misreads the user, skips a step, or is manipulated.

## One loop, no conversation graph

Every agent that answers users runs the same loop: call the model, run the tools it asks for, and repeat until it replies. There is no node graph to author and no "current step" to keep in sync with what the user said.

Users change topic, correct themselves, and answer two questions at once. In a graph, each of those is an edge someone has to draw. In the harness, the user can say anything in any order, and only the **actions** are gated.

A multi-step process such as a booking or a refund is a [Guarded Procedure](./procedures.md): a state schema, short instructions, and actions with preconditions.

## What happens in one turn

```mermaid
flowchart TD
  accTitle: One turn in the conversational harness
  accDescr: A message is admitted and saved, the model runs with the active procedure state, each tool call passes policy and guards before it is executed and recorded, and the turn closes by saving the conversation.
  message[User message] --> admit[Input guardrails, then save]
  admit --> model[Model call]
  model -->|tool call| policy{Policy}
  policy -->|deny| result[Result goes back to the model]
  policy -->|ask| pause[Pause for a person]
  policy -->|allow| guards{Schema, canRun, confirmation}
  guards -->|blocked| result
  guards -->|ready| run[Record the call, run it, save the result]
  run --> result
  result --> model
  model -->|text| close[Save the conversation and end the turn]
```

1. **Admit.** Input guardrails check the message. A blocked message is not saved and does not reach the model.
2. **Call the model.** The prompt holds your instructions, a one-line catalog of procedures, and the state of any procedure in progress.
3. **Gate each tool call.** Policy decides first. A procedure action then checks its state and preconditions. A blocked call returns a reason the model can read.
4. **Execute through the journal.** Kuralle saves the intent, runs the tool, and saves the result.
5. **Close.** The conversation, procedure state, and journal are saved. The run becomes `idle` until the next message.

## Guarantees

- **A confirmation needs the user to agree.** An action with `requiresConfirmation` runs only after the user agreed to its current details. See [Require confirmation](./procedures.md#require-confirmation).
- **Preconditions run in code.** An action whose `canRun` returns a reason does not execute, whatever the model says.
- **Finished effects are not repeated on a retry.** An interrupted non-idempotent effect stops the run with `UncertainEffectError`. See [Durable Execution](./durable-execution.md).
- **No language lists.** Kuralle does not match words such as "yes" or "cancel" in any language. The model interprets the user, and code checks the turn boundary and the state.

> **What the harness does not check**
>
> The harness cannot tell whether the model described the details accurately or whether the user agreed. It guarantees that the user had a chance to respond after the last change. For actions that need stronger proof, add [human approval](./durable-execution.md#pause-and-resume) or verify in your own service.

## Prompt caching

Tool definitions and the procedure catalog stay the same for the whole conversation, even when an action is blocked. Procedure state goes at the end of the prompt, after the part that providers cache. A state change therefore does not discard the cached prefix.

## Where the harness runs

The same agent runs on each host. The host supplies storage and delivery.

| Host | Package | Conversation state |
|---|---|---|
| Node.js or Bun | [`@kuralle-agents/hono-server`](./deployment.md#hono-nodejs-or-bun) | The [session store](./sessions.md) you configure |
| Cloudflare Workers | [`@kuralle-agents/cf-agent`](./deployment.md#cloudflare-workers) | SQLite in the conversation's Durable Object |

## Related

- [Guarded Procedures](./procedures.md) — define a multi-step process.
- [Agents](./agents.md) — the fields that shape an agent.
- [Tool Policy](./policy.md) — allow, ask, or deny any tool call.
- [Durable Execution](./durable-execution.md) — retries, recovery, and approvals.
