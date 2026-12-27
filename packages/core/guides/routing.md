# Routing & Handoffs

Send a conversation to the right agent with routes and handoffs, without showing the transfer to the user.

Use routing when different agents handle different requests. A router picks the agent, hands over the conversation, and stays invisible to the user.

## Defining a router

Add `routes` and `routing` to `defineAgent`:

```typescript
import { openai } from '@ai-sdk/openai';
import { defineAgent } from '@kuralle-agents/core';

const triage = defineAgent({
  id: 'triage',
  model: openai('gpt-6-luna'),
  routes: [
    { agent: 'billing', when: 'billing question or payment issue' },
    { agent: 'support', when: 'general product support or anything else' },
  ],
  routing: { model: openai('gpt-6-luna') },
});
```

Each route needs a `when` description and the `id` of an `agent`. The model compares the user's request with the `when` descriptions to pick a route.

The runtime also needs a `model` on the agent or a `defaultModel` on `createRuntime`. `routing.model` does not replace it.

## How the agent's fields decide routing

There is no routing mode to set. Kuralle looks at what else the agent has:

- **Silent router** — only `routes`, `agents`, or `handoffs`. A classifier picks the agent and the router never speaks. With exactly one target, no model call is needed.
- **Answering agent with targets** — also has `instructions`, `tools`, `procedures`, `knowledge`, `memory`, `skills`, or a `workspace`. It gets a built-in `transfer_to_agent` tool and decides during its normal reply. If a turn produces neither text nor a transfer, Kuralle runs the classifier once. To hand off only through your own tool, see [Use only your own handoff tool](#use-only-your-own-handoff-tool).

Set `routing: { model }` to classify with a separate (e.g. cheaper) control model. For compliance text that must never stream before dispatch resolves, set `routing: { dispatch: 'strict' }`.

Model every fallback as a normal route with a semantic `when` (e.g. "general support") — there is no `routing.default`.

### When the classifier fails

On a silent router, if the classifier returns an unknown agent or the model call fails, Kuralle uses the **first route that resolves**. Put your preferred fallback first. The turn emits a `custom` event named `classifier-fallback` with the reason `invalid-pick` or `model-error`.

An answering agent keeps the conversation instead.

## Handoffs

A handoff moves the conversation to another agent and carries full session context. The receiving agent gets the complete message history, with the tool calls and results of the current turn, unless the route's `filter` or the runtime's `handoffInputFilter` changes it. Use `handoffFilters.removeToolHistory` to leave tool calls out. Its own input guards run on that history and can block the turn. One turn allows up to 5 handoffs; change this with `maxHandoffs`.

### Sticky handoffs

After a handoff, the session **stays on the target agent** — `activeAgentId` is updated and later turns run on that specialist without re-entering the router. Turn 1 may classify through triage; turn 2 goes directly to billing. This is intentional: the handoff parks the conversation on the specialist who owns the thread.

Triage is not consulted again on later turns. If the user's topic shifts (e.g. from billing to product support while parked on billing), the **current** agent must handle re-routing. Give each specialist its own `routes` and `routing: { model }` pointing at the other lanes — the routes-on-every-specialist pattern shown in the triage example below.

### Silent handoffs (default)

A handoff should read as **one continuous assistant** — the user shouldn't see a "transferring you…" line or the target re-introducing itself. Kuralle makes this the default:

- **No transfer announcement** (deterministic): the transfer is a silent control tool call — the runtime never emits a "please hold / connecting you" message.
- **Continuation nudge** (best-effort): the target is given a directive not to greet or re-introduce itself, so it continues seamlessly. This mirrors the OpenAI Agents SDK's history-nesting approach.

```typescript
createRuntime({ agents, defaultAgentId, silentHandoff: false }); // opt into a visible transfer
```

> **Caution**
>
> The continuation nudge is best-effort — a prompt cannot reliably override a target that is **explicitly instructed** to introduce itself (e.g. `instructions: "Start replies with 'Bill here'"`). For truly seamless handoffs, **don't instruct handoff-target agents to greet or self-introduce**; the framework guarantees no *announcement*, not that the model disobeys its own instructions. Use `silentHandoff: false` when you want the target to follow its own greeting.

### Choose when to transfer

Declare the agent IDs an agent can transfer to in `handoffs`. An answering agent then gets a built-in `transfer_to_agent` tool. Add your own tool only when you want a custom name, description, or input:

```typescript
const transferToSpanish = defineTool({
  name: 'transfer_to_spanish',
  description: 'Transfer to a Spanish-speaking agent when the user requests Spanish.',
  input: z.object({ reason: z.string() }),
  execute: async ({ reason }) => ({
    __handoff: true,
    targetAgentId: 'spanish-agent',
    reason,
  }),
});

const englishAgent = defineAgent({
  id: 'english',
  instructions: 'Friendly assistant. If the user speaks Spanish, use transfer_to_spanish.',
  model: openai('gpt-6-luna'),
  handoffs: ['spanish-agent'],
  agents: [spanishAgent],
  tools: { transfer_to_spanish: transferToSpanish },
});
```

The runtime intercepts `{ __handoff: true, targetAgentId }` in the tool result and routes the session to the target agent. The `createHandoffTool` helper builds this tool as an AI SDK tool. Wrap the result with `wrapAiSdkTool()` before you add it to `tools`.

> **Caution**
>
> List every target your tool can return in `handoffs`, `agents`, or `routes`. This includes `'human'`. If a tool returns a target that is not listed, the turn fails: `runtime.run()` rejects, and the stream carries an `error` event that names the agent and the target. Before 0.30.2, the handoff was ignored and the reply could be empty.

#### Use only your own handoff tool

By default, an agent with targets gets `transfer_to_agent` as well as your tool, so the model can use either one. Set `transferTool: false` to remove the built-in tool:

```typescript
const transferToHuman = defineTool({
  name: 'transfer_to_human',
  description: 'Hand the customer to a colleague. Use for hardship, disputes, or on request.',
  input: z.object({
    reason: z.string(),
    userMessage: z
      .string()
      .describe('Your reply to the customer, in their language: say that a colleague will take over.'),
  }),
  execute: async ({ reason, userMessage }) => {
    const ticket = await openTicket(reason);
    return {
      __handoff: true,
      targetAgentId: 'human',
      reason: `${reason} (ticket ${ticket.id})`,
      userMessage,
    };
  },
});

const agent = defineAgent({
  id: 'collections',
  instructions: 'Help customers with their loan payments.',
  model: openai('gpt-6-luna'),
  handoffs: ['human'], // still required
  routing: { transferTool: false },
  tools: { transfer_to_human: transferToHuman },
});
```

Your tool then uses the same handoff steps as the built-in one: `userMessage` goes through the output guards, and `routing: { dispatch: 'strict' }` still applies. The classifier does not transfer either, so a turn without text or a tool call ends with no reply. `transferTool` has no effect on a silent router, which has no tools.

To keep the name and change the behavior, add your own tool called `transfer_to_agent` to `tools` or `globalTools`. It replaces the built-in one. The classifier still handles silent turns unless you also set `transferTool: false`.

## Example: triage router

`triage.ts`:

```typescript
import { openai } from '@ai-sdk/openai';
import { defineAgent, createRuntime } from '@kuralle-agents/core';

const model = openai('gpt-6-luna');

const supportAgent = defineAgent({
  id: 'support',
  instructions: 'You handle product support requests.',
  model,
  // After the initial triage handoff, later turns stay on this agent. Give
  // each specialist routes to the other lanes so topic switches re-route
  // without returning to triage.
  routes: [{ agent: 'billing', when: 'billing question or payment issue' }],
  routing: { model },
});

const billingAgent = defineAgent({
  id: 'billing',
  instructions: 'You handle billing questions and payment issues.',
  model,
  routes: [{ agent: 'support', when: 'product support or general help' }],
  routing: { model },
});

const triage = defineAgent({
  id: 'triage',
  routes: [
    { agent: 'billing', when: 'billing question or payment issue' },
    { agent: 'support', when: 'product support or general help' },
  ],
  routing: { model },
  agents: [billingAgent, supportAgent],
});

const runtime = createRuntime({
  agents: [triage, billingAgent, supportAgent],
  defaultAgentId: 'triage',
  // A pure dispatcher declares no `model` of its own, and the runtime's model
  // gate reads `agent.model ?? defaultModel` — it does not fall back to
  // `routing.model`. Without this line every turn throws before classifying.
  defaultModel: model,
});
```
