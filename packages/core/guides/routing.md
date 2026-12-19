# Routing & Handoffs

Route between agents and hand off conversations without leaking triage state.

When a conversation can go to multiple specialists, you need a router. Kuralle's `routes` + `routing` setup handles the decision and the handoff without surfacing triage logic to the user.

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

Each `routes` entry needs a `when` description and a target — either an `agent` (a destination agent's `id`) or a `flow` (a flow on this agent). The model uses the `when` descriptions to select the right route.

The runtime also needs a `model` on the agent or a `defaultModel` on `createRuntime`. `routing.model` does not replace it.

## Derived routing behavior

Routing is derived from which fields you populate — there is no `routing.mode`:

- **Pure dispatcher** — `routes` / `agents` / `handoffs` only, with no local answering surface (no `instructions`, `tools`, `flows`, etc.). The runtime runs a silent internal classifier and dispatches without speaking. With exactly one target agent and no flows, it dispatches without a model call.
- **Answering agent** — has `instructions`, `flows`, `tools`, or other local affordances. Host-control tools (`enter_flow`, `transfer_to_agent`) fold routing into the speaking turn; a **lazy** model-reasoned guard runs only when the turn produces no answer and no control tool, catching the case where the model neither answered nor routed. If the agent has a flow marked `binding`, it classifies before speaking on every turn instead.

Set `routing: { model }` to classify with a separate (e.g. cheaper) control model. For compliance text that must never stream before dispatch resolves, set `routing: { dispatch: 'strict' }`.

Model every fallback as a normal route with a semantic `when` (e.g. "general support") — there is no `routing.default`.

### Classifier fallback (pure dispatchers)

On a **pure dispatcher**, when the classifier returns an unusable pick (`invalid-pick`) or the control model fails (`model-error`), the runtime falls back to the **first declared route** — resolved with the same validity rules as a normal salvage, then the first valid transfer target if that route cannot resolve. The turn only throws when nothing is resolvable, which is a configuration error. An aborted classifier call still aborts the turn; fallback does not swallow cancellation.

Route order therefore matters: put the lane you want as the automatic fallback **first**. The runtime emits a `classifier-fallback` telemetry event (`reason`: `invalid-pick` | `model-error`) when fallback fires.

Answering agents (`allowKeep: true`) do not get this automatic fallback — an invalid classifier verdict keeps the current agent instead.

## Handoffs

A handoff moves the conversation to another agent and carries full session context. The receiving agent gets the complete message history unless the route's `filter` or the runtime's `handoffInputFilter` changes it. Its own input guards run on that history and can block the turn. One turn allows up to 5 handoffs; change this with `maxHandoffs`.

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
