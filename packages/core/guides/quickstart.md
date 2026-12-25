# Quickstart

Install Kuralle, define an agent with a tool, stream a reply, and connect a React chat UI.

In this tutorial you build an agent that calls a tool and streams its reply to the terminal. Then you continue the conversation in a second turn and connect a React UI.

**Before you start:** you need Node.js 20 or later, or Bun, and an API key for a model provider. The examples use OpenAI.

## Build the agent

1. Install Kuralle and its peers. The `ai` package is the Vercel AI SDK; bring your own provider.

   ```bash
   npm install @kuralle-agents/core @ai-sdk/openai@^4 ai@^7 zod@^4.1.8
   ```

2. Set your API key.

   ```bash
   export OPENAI_API_KEY=sk-...
   ```

3. Define a tool. `defineTool` takes a Zod input schema and an async `execute` function. The return value is passed back to the model as a tool result.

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

4. Define an agent and wire the tool. The runtime shows every tool in `tools` to the model and records each call.

   ```typescript
   import { openai } from '@ai-sdk/openai';
   import { defineAgent } from '@kuralle-agents/core';

   const agent = defineAgent({
     id: 'support',
     instructions: 'Helpful support agent. Use the echo tool when asked.',
     model: openai('gpt-6-luna'),
     tools: { echo },
   });
   ```

5. Create a runtime and run a turn. `runtime.run()` returns a `TurnHandle`. Stream events by iterating `handle.events` — it's a property, not a method call.

   ```typescript
   import { createRuntime } from '@kuralle-agents/core';

   const runtime = createRuntime({ agents: [agent], defaultAgentId: 'support' });

   const handle = runtime.run({ input: 'Use echo to say "hello"' });
   for await (const part of handle.events) {
     if (part.type === 'text-delta') process.stdout.write(part.payload.delta);
     if (part.type === 'done') console.log('\nSession:', part.payload.sessionId);
   }
   await handle;
   ```

> **Note**
>
> `handle.events` is a property on `TurnHandle`, not a method. Writing `handle.events()` with parentheses will throw.

## Full example

Put it all together in `agent.ts`:

`agent.ts`:

```typescript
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
  tools: { echo },
});

const runtime = createRuntime({
  agents: [agent],
  defaultAgentId: 'support',
});

let sessionId: string | undefined;

async function chat(input: string) {
  const handle = runtime.run({ input, sessionId });
  for await (const part of handle.events) {   // events is a property, not a method
    if (part.type === 'text-delta') process.stdout.write(part.payload.delta);
    if (part.type === 'done') sessionId = part.payload.sessionId;
  }
  await handle;
}

await chat('Use echo to say "hello"');
await chat('What did I just ask you to do?');
```

Run it:

```bash
OPENAI_API_KEY=sk-... npx tsx agent.ts
```

The agent calls `echo`, then streams a reply that contains "hello".

## Streaming events

The `handle.events` async iterable emits `StreamPart` events. The most common:

| Event type | When | Key fields |
|---|---|---|
| `text-start` | Assistant message begins | `part.payload.id: string` |
| `text-delta` | Each text chunk from the model | `part.payload.id: string`, `part.payload.delta: string` |
| `text-end` | Assistant message complete | `part.payload.id: string` |
| `text-cancel` | Partial message retracted (gate block) | `part.payload.id: string`, `part.payload.reason: string` |
| `tool-call` | Before a tool executes | `part.payload.toolName`, `part.payload.args` |
| `tool-result` | After a tool executes | `part.payload.toolName`, `part.payload.result` |
| `error` | The turn failed | `part.payload` |
| `done` | Turn ended — successfully **or not** | `part.payload.sessionId` |

Save `part.payload.sessionId` and pass it back on subsequent turns to continue in the same session.

> **`done` is not success, and the loop does not throw**
>
> A failed turn emits `model-call-start → error → model-call-end → error → done`. The
> `for await` loop drains it and completes normally, so a client that handles only `text-delta`
> and `done` prints a session id and looks like it worked.
>
> `await handle` is where a failed turn throws — it is the error boundary, not a formality.
> Handle `error` parts if you want the reason inline, and always await the handle:
>
> ```typescript
> async function main() {
>   const handle = runtime.run({ input: 'Use echo to say "hello"' });
>   for await (const part of handle.events) {
>     if (part.type === 'text-delta') process.stdout.write(part.payload.delta);
>     if (part.type === 'error') console.error('\n[error]', part.payload);
>   }
>   await handle; // throws if the turn failed
> }
>
> main().catch((err) => { console.error(err); process.exit(1); });
> ```

## Session continuity

```typescript
let sessionId: string | undefined;

async function chat(input: string) {
  const handle = runtime.run({ input, sessionId });
  for await (const part of handle.events) {
    if (part.type === 'text-delta') process.stdout.write(part.payload.delta);
    if (part.type === 'done') sessionId = part.payload.sessionId;
  }
  await handle;
}
```

The runtime auto-assigns a session ID on the first turn and persists conversation history. By default it uses an in-process `MemoryStore`; use Postgres or your own store in production. See [Sessions & State](./sessions.md).

## Web UI with `useChat`

`@kuralle-agents/hono-server` returns an AI SDK `UIMessageStream` from `POST /api/chat/sse`, so `useChat` can read it directly. Install `@ai-sdk/react@^4` in your React app and point the transport at that endpoint:

```tsx
'use client';

import { useChat } from '@ai-sdk/react';
import { DefaultChatTransport } from 'ai';
import type { KuralleUIMessage } from '@kuralle-agents/core';

const transport = new DefaultChatTransport<KuralleUIMessage>({ api: '/api/chat/sse' });

export function Chat() {
  const { messages, sendMessage } = useChat<KuralleUIMessage>({
    transport,
    onData: (part) => {
      // Approval requests arrive here and are not stored in message.parts.
      if (part.type === 'data-kuralle-control') console.log(part.data.interrupt);
    },
  });

  return (
    <div>
      {messages.map((m) => (
        <div key={m.id}>
          {m.parts.map((part, i) =>
            part.type === 'text' ? <span key={i}>{part.text}</span> : null
          )}
        </div>
      ))}
      <button onClick={() => sendMessage({ text: 'Hello' })}>Send</button>
    </div>
  );
}
```

Kuralle events arrive as typed `data-kuralle-*` parts:

| Part type | Persisted? | Use for |
|---|---|---|
| `data-kuralle-control` | No (`onData` only) | Approval requests and interrupted turns |
| `data-kuralle-custom` | No (`onData` only) | Events your own code emits |
| `data-kuralle-interactive` | Yes (`message.parts`) | Buttons and lists |
| `data-kuralle-safety` | Yes (`message.parts`) | Blocked messages |
| `data-kuralle-handoff` | Yes (`message.parts`) | A change of agent |

For non-UI consumers that need raw `StreamPart` JSON-SSE (such as curl), append `?format=raw` to `/api/chat/sse`. See [Deployment](./deployment.md).

## Next steps

- [Agents](./agents.md) — how `defineAgent` derives behavior from the fields you set.
- [Guarded Procedures](./procedures.md) — collect details and act only when your rules are met.
- [Tools](./tools.md) — tool settings, limits, and recovery.
- [Sessions & State](./sessions.md) — durable session backends for production.
- [Deployment](./deployment.md) — serve agents with `createKuralleChatRouter`.
