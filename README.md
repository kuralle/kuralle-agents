# Kuralle

Kuralle is a TypeScript framework for building conversational AI agents that hold a natural conversation and act only when your rules are met.

## Why Kuralle

An agent that books, refunds, or charges has two jobs. It must follow a person who changes their mind and answers out of order, and it must never act early or act twice.

Kuralle keeps those jobs apart. The model runs the conversation in one loop. Your code guards each action that has consequences, with a state schema, a precondition, and a confirmation step. There is no graph of steps to maintain, and the rules hold in any language because no step depends on matching words.

> Rule of thumb: if an action must not run early, put the rule in a procedure, not in the prompt.

## Primitives

- **Agents** — `defineAgent` with instructions, a model, and tools. What an agent does depends on the fields you set.
- **Guarded Procedures** — `defineProcedure` declares the details to collect and the actions they lead to. Kuralle blocks an action until its state is valid, its precondition passes, and the user has confirmed.
- **Tools** — `defineTool` with a Zod input schema and an async function. Kuralle records every call, so a retried turn reuses finished results.
- **Routing and handoffs** — `routes` sends each message to the right specialist without announcing it. `handoffs` lets agents pass a conversation to each other.
- **Policy** — decide whether each tool call is allowed, denied, or needs a person's approval.
- **Runtime** — `createRuntime` manages sessions, streaming, approvals, and recovery on Node.js, Bun, and Cloudflare Workers.
- **Observability** — each run produces a structured trace. Read it with `kuralle trace`, export it over OTLP or to Langfuse, or show it in your app with `@kuralle-agents/trace-ui`.

If a call is interrupted before its result is saved, the run stops with `UncertainEffectError`. You check whether the payment or booking went through instead of repeating it. See [Durable Execution](https://agents.kuralle.com/guides/durable-execution).

## Installation

```bash
npm install @kuralle-agents/core @ai-sdk/openai@^4 ai@^7 zod@^4.1.8
```

Core requires AI SDK 7 and Zod 4.1.8 or later in the 4.x series. Choose the provider package for your model.

Upgrading from 0.28? Flows are replaced by Guarded Procedures. Follow [Upgrade to 0.29](https://agents.kuralle.com/upgrade-0-29/).

## Your first agent

```ts
import { openai } from '@ai-sdk/openai';
import { z } from 'zod';
import { defineAgent, defineTool, createRuntime } from '@kuralle-agents/core';

const echo = defineTool({
  name: 'echo',
  description: 'Echo back the provided text',
  input: z.object({ text: z.string() }),
  execute: async ({ text }) => ({ echoed: text }),
});

const agent = defineAgent({
  id: 'support',
  name: 'Support Agent',
  instructions: 'Helpful support agent. Use the echo tool when asked.',
  model: openai('gpt-6-luna'),
  tools: { echo }, // model-visible and wired through the durable executor
});

const runtime = createRuntime({
  agents: [agent],
  defaultAgentId: 'support',
});

let sessionId: string | undefined;

async function chat(input: string) {
  const handle = runtime.run({ input, sessionId });
  for await (const part of handle.events) {           // events is a property, not a method
    if (part.type === 'text-delta') process.stdout.write(part.payload.delta);
    if (part.type === 'done') sessionId = part.payload.sessionId;
  }
  await handle;
}

chat('Use echo to say "hello"').catch((error) => {
  console.error(error);
  process.exit(1);
});
```

Run it:

```bash
OPENAI_API_KEY=sk-... npx tsx agent.ts
```

## Guard an action

This procedure collects a day and a party size, then books the table. Kuralle blocks `reserve` until both details are valid and the guest has replied since the last change:

```ts
import { openai } from '@ai-sdk/openai';
import { defineAgent, defineProcedure } from '@kuralle-agents/core';
import { z } from 'zod';

const booking = defineProcedure<{ day: string; guests: number }>({
  id: 'booking',
  description: 'Reserve a restaurant table',
  stateSchema: z.object({
    day: z.enum(['friday', 'saturday', 'sunday']),
    guests: z.number().int().min(1).max(12),
  }),
  instructions: 'Read the day and the number of guests back, and ask the guest to confirm.',
  actions: {
    reserve: {
      description: 'Reserve the table',
      canRun: ({ guests }) => (guests ?? 0) <= 8 || 'We seat at most 8. Offer to split the party.',
      requiresConfirmation: true,
      effect: 'non_idempotent_write',
      completesProcedure: true,
      execute: async ({ state }) => ({ reservationId: 'R-1042', ...state }),
    },
  },
});

export const host = defineAgent({
  id: 'host',
  instructions: 'You are the host of a small restaurant.',
  model: openai('gpt-6-luna'),
  procedures: [booking],
});
```

See [Guarded Procedures](https://agents.kuralle.com/guides/procedures) for the full guide, and [Examples](https://agents.kuralle.com/examples/) for complete applications.

> **Voice is out of scope.** Cascaded voice and telephony transports (LiveKit, WebSocket, SIP, Twilio, SmartPBX) live in **[kuralle/kuralle-livekit](https://github.com/kuralle/kuralle-livekit)**. Provider-native speech-to-speech has been removed from this repo; Kuralle is text-first. Inbound **voice notes** are still supported as multimodal audio input — see the Multimodal guide.

## Packages

| Package | Use when |
|---------|----------|
| [`@kuralle-agents/core`](https://www.npmjs.com/package/@kuralle-agents/core) | Always — agents, procedures, tools, runtime, sessions, memory, and tracing |
| [`@kuralle-agents/deployment`](https://www.npmjs.com/package/@kuralle-agents/deployment) | Versions, releases, sticky thread pins, runtime binding, D1/Node deployment adapters |
| [`@kuralle-agents/hono-server`](https://www.npmjs.com/package/@kuralle-agents/hono-server) | Serving agents over HTTP/SSE/WebSocket on Node.js or Bun |
| [`@kuralle-agents/cf-agent`](https://www.npmjs.com/package/@kuralle-agents/cf-agent) | Deploying to Cloudflare Workers with Durable Objects |
| [`@kuralle-agents/trace-ui`](https://www.npmjs.com/package/@kuralle-agents/trace-ui) | Embeddable read-only trace waterfall and span detail viewer |
| [`@kuralle-agents/postgres-store`](https://www.npmjs.com/package/@kuralle-agents/postgres-store) | Postgres stores for sessions, runs, memory, traces, and deployments |
| [`@kuralle-agents/cli`](https://www.npmjs.com/package/@kuralle-agents/cli) | `kuralle` CLI for agents and scripts — JSON turns, approvals, memory, simulation, trace inspection |
| [`@kuralle-agents/fs`](https://www.npmjs.com/package/@kuralle-agents/fs) | Portable workspace filesystems, plus `packageSkillsDirectory` for bundling skills |
| [`@kuralle-agents/client`](https://www.npmjs.com/package/@kuralle-agents/client) | One `Session` interface over in-process, hosted HTTP, and Cloudflare targets |
| [`@kuralle-agents/mcp`](https://www.npmjs.com/package/@kuralle-agents/mcp) | Tools from Model Context Protocol servers |
| [`@kuralle-agents/plugins`](https://www.npmjs.com/package/@kuralle-agents/plugins) | Loading third-party Agent Plugins |
| [`@kuralle-agents/messaging`](https://www.npmjs.com/package/@kuralle-agents/messaging) | Connecting messaging channels to a runtime |
| [`@kuralle-agents/messaging-meta`](https://www.npmjs.com/package/@kuralle-agents/messaging-meta) | WhatsApp, Messenger, and Instagram clients |
| [`@kuralle-agents/engagement`](https://www.npmjs.com/package/@kuralle-agents/engagement) | Messaging windows, templates, consent, and broadcasts |
| [`@kuralle-agents/commerce`](https://www.npmjs.com/package/@kuralle-agents/commerce) | Carts, catalogs, and idempotent orders |
| [`@kuralle-agents/http-client`](https://www.npmjs.com/package/@kuralle-agents/http-client) | HTTP requests with retry and rate limits |

## Documentation

- [agents.kuralle.com](https://agents.kuralle.com) — guides, API reference, concepts
- `node_modules/@kuralle-agents/core/guides/` — the same guides, matching the version you installed
- [CONTRIBUTING.md](CONTRIBUTING.md) — monorepo dev setup, build, test, publish
- [CHANGELOG.md](CHANGELOG.md) — release history
- [LICENSE](LICENSE)

### Coding agents

Install the Kuralle skill into Claude Code, Cursor, OpenCode, Codex, and other agents:

```bash
npx skills add kuralle/kuralle-agents --skill kuralle-agents
```

It routes to the right guide, maps the packages, and carries verified signatures for
`defineAgent`, `defineTool`, `defineProcedure`, and `createRuntime`. Source: [`skills/kuralle-agents/`](skills/kuralle-agents).
