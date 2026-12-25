# Agents

Define an agent with instructions, tools, procedures, routing, memory, and knowledge using defineAgent.

`defineAgent` defines every kind of agent in Kuralle. The fields you set decide what the agent does, so there is no agent type to choose.

## Define a minimal agent

An agent that answers users needs an `id`, `instructions`, and a `model`:

```typescript
import { openai } from '@ai-sdk/openai';
import { defineAgent } from '@kuralle-agents/core';

const agent = defineAgent({
  id: 'support',
  instructions: 'You are a helpful support agent.',
  model: openai('gpt-6-luna'),
});
```

Add fields to change its behavior:

| Add | The agent can |
|---|---|
| `tools` | Call your functions |
| `procedures` | Complete a multi-step process with guarded actions |
| `routes`, or `agents` and `handoffs` | Send the conversation to another agent |
| `knowledge` | Answer from your documents |
| `memory` | Remember a user between sessions |
| `workspace` and `skills` | Read files and load instructions when it needs them |

You can combine them. One agent can have tools, a procedure, and routes at the same time.

## Fields

```typescript
defineAgent({
  id: string,
  name?: string,
  description?: string,
  instructions?: Instructions,              // string, or a function of session state
  model?: LanguageModel,
  controlModel?: LanguageModel,             // routing model; defaults to `model`
  tools?: Record<string, AnyTool>,           // functions the model can call
  globalTools?: Record<string, AnyTool>,     // same, by convention always-safe tools
  procedures?: ProcedureDefinition[],       // guarded multi-step processes
  routes?: Route[],                         // where to send which requests
  routing?: RoutingPolicy,                  // routing config — see Routing guide
  agents?: AgentConfig[],                   // composed sub-agents
  handoffs?: string[],                      // agent IDs this agent can hand off to
  knowledge?: AgentKnowledge,               // grounding sources
  memory?: AgentMemory,                     // long-term memory
  guardrails?: Guardrails,                  // input / output guardrails
  limits?: Limits,                          // step / turn limits
  validate?: ValidationCapability[],        // post-turn validation
  policy?: Policy,                          // allow / ask / deny tool calls
  workspace?: AgentWorkspaceConfig,         // portable or per-session filesystem
  skills?: SkillSource,                     // progressively disclosed procedures
})
```

### `instructions`

A string that describes the agent's role, tone, and limits. It can also be a function that receives the saved state and returns a string:

```typescript
defineAgent({
  id: 'support',
  model: openai('gpt-6-luna'),
  instructions: ({ state }) => `You are a support agent. Customer tier: ${state.tier ?? 'standard'}.`,
});
```

Keep instructions short. When they start to describe steps, required details, or conditions for acting, move that part to a [procedure](./procedures.md).

### `tools`

`tools` is a record of tools created with `defineTool`. Kuralle shows them to the model and records every call in a journal:

```typescript
import { defineTool } from '@kuralle-agents/core';

const tools = { echo, lookup };

defineAgent({
  id: 'support',
  instructions: '...',
  model: openai('gpt-6-luna'),
  tools,   // the model can call these
});
```

Use `globalTools` for tools that are safe at any time, such as looking up opening hours. Put tools that change data in `tools`, or make them actions of a [procedure](./procedures.md) when they have preconditions. Convert a raw AI SDK tool with `wrapAiSdkTool()` before you add it to either record.

> **Note**
>
> A finished call returns its saved result on retry. A call that was interrupted before its result was saved raises `UncertainEffectError` instead of running again. See [Recover an uncertain tool call](./durable-execution.md#recover-an-uncertain-tool-call).

### `procedures`

`procedures` lists the multi-step processes the agent can complete, each created with `defineProcedure`. The model starts one when the user's request matches its `description`, and Kuralle keeps its state between turns. See [Guarded Procedures](./procedures.md).

### `guardrails` and `limits`

Input guardrails check each new message before it is saved or routed. A blocked message goes no further.

`limits` bounds the work in one turn, including model steps and tool calls. See [Limit tool calls](./tools.md#limit-tool-calls).

### `controlModel`

`controlModel` makes routing decisions, while `model` talks to the user. It defaults to `model`. Set it to route with a different model, for example a cheaper one.

### `workspace` and `skills`

`workspace` gives the agent a filesystem, fixed or resolved per session. The model can only read it unless you set `modelWritable: true`. `skills` lists instructions the model can load when a task needs them, through the `load_skill` and `read_skill_resource` tools.

See [Workspaces](./workspace.md), [Skills](./skills.md), and the complete [Release Governance Agent](https://github.com/kuralle/kuralle-agents/tree/main/apps/examples/release-governance-agent) for a read-only repository, a writable output folder, a skill, and a custom policy working together.

### `routes` and `routing`

`routes` describes which agent handles which kind of request. An agent with routes and nothing to answer with is a silent router. An agent that also answers users transfers through a built-in tool. See [Routing & Handoffs](./routing.md).

### `agents` and `handoffs`

`agents` registers the agents this one works with. `handoffs` lists the agent ids it may transfer to. Users do not see a transfer message by default. See [Silent handoffs](./routing.md#silent-handoffs-default).

### `knowledge` — who invokes retrieval

`knowledge` connects the agent to the retriever you configured on `createRuntime`. `knowledge.autoRetrieve` decides who starts a search:

| `knowledge.autoRetrieve` | Behavior | When to use |
|---|---|---|
| `true` (default) | Kuralle searches before every answer and adds the results to the prompt. | Every answer must be based on your documents. |
| `false` | The model gets a `knowledge_search` tool and decides when to search. | Only some answers need your documents, or the agent mostly routes. |

Omit `knowledge` to turn retrieval off for an agent. See [Knowledge & Retrieval](./knowledge.md) to connect a retriever.

## Example

`define-agent.ts`:

```typescript
import { openai } from '@ai-sdk/openai';
import { defineAgent, defineProcedure, defineTool } from '@kuralle-agents/core';
import { z } from 'zod';

const model = openai('gpt-6-luna');

// Conversation only
export const chatAgent = defineAgent({
  id: 'chat',
  instructions: 'You are a helpful assistant.',
  model,
});

// With a tool
const lookup = defineTool({
  name: 'lookup',
  description: 'Look up a product by ID',
  input: z.object({ id: z.string() }),
  retryPending: true, // Safe to repeat, because it only reads.
  execute: async ({ id }) => ({ name: `Product ${id}`, price: 49.99 }),
});

export const catalogAgent = defineAgent({
  id: 'catalog',
  instructions: 'Answer product questions using the lookup tool.',
  model,
  tools: { lookup },
});

// With a procedure
const returns = defineProcedure<{ orderId: string; reason: string }>({
  id: 'returns',
  description: 'Return a delivered order',
  stateSchema: z.object({
    orderId: z.string().min(1),
    reason: z.enum(['damaged', 'late', 'wrong_item']),
  }),
  instructions: 'Ask for the order id and the reason, then open the return.',
  actions: {
    open: {
      description: 'Open the return',
      completesProcedure: true,
      execute: async ({ state }) => ({ returnId: `RET-${state.orderId}` }),
    },
  },
});

export const returnsAgent = defineAgent({
  id: 'returns-desk',
  instructions: 'You help customers return orders.',
  model,
  procedures: [returns],
});
```
