# Package map

Every package publishes as `@kuralle-agents/<name>` and versions in lockstep.
Current version: read any package's `package.json` —
do not quote a version from this file.

Install only what the task needs. `core` plus a provider is enough to run an
agent.

## Where each package's docs live

Every package installs a `README.md` you can read at
`node_modules/@kuralle-agents/<pkg>/README.md`. It is the same text npm shows.

`core` also installs `guides/`: all 24 framework guides, generated from the docs site
to match the installed version. Start at `guides/README.md`.

Read the installed copy before the website. It is version-matched; the site
always describes the latest release.

## Start here

| Package | Reach for it when |
|---|---|
| `core` | Always. Supplies `defineAgent`, `defineTool`, `defineProcedure`, `createRuntime`, sessions, skills, policy, memory, tracing. |
| `cli` | Running one turn of a local agent, inspecting a hosted session, or compiling an agent folder. Binary is `kuralle`. |
| `client` | Building your own hosted or local session client. |

`core` ships subpath exports — `@kuralle-agents/core/harness`, `/runtime`,
`/session`, `/tools`, `/memory`, `/tracing`, `/guards`, `/capabilities`,
`/types`, and `/testing` entries. Check
`packages/core/package.json` `exports` before assuming a symbol lives at the
root.

## Hosting the runtime

| Package | Reach for it when |
|---|---|
| `hono-server` | Hosting `createRuntime()` on Node or Bun over HTTP, SSE, and WebSocket. |
| `cf-agent` | Hosting on Cloudflare Workers with Durable Objects. Supplies `KuralleAgent`, SQLite-backed stores, and the DO scheduler. |
| `deployment` | Canonical agent revisions, releases, and thread pins. |

## Persistence

| Package | Supplies | Runs on |
|---|---|---|
| `postgres-store` | Session, run, memory, trace, and deployment stores | Node, Bun |
| `cf-agent` | SQLite stores for sessions, runs, memory, and traces | Cloudflare Durable Objects |

The default `SessionStore` is an in-process `MemoryStore` from `core`. Replace it
before a second replica exists.

## Capabilities

| Package | Reach for it when |
|---|---|
| `fs` | The agent needs a portable filesystem or a workspace. `/node` has `packageSkillsDirectory`. |
| `mcp` | The agent calls an MCP server. |
| `plugins` | Loading a third-party Agent Plugin with `loadAgentPlugin`. |
| `commerce` | Carts, idempotent orders, catalog contracts. |
| `http-client` | Calling a REST API with retry, rate limiting, and error classification. |

For document search, write a [retriever](https://agents.kuralle.com/guides/knowledge)
over your own database. Kuralle ships no vector store or document loader.

## Channels

| Package | Reach for it when |
|---|---|
| `messaging` | The channel-agnostic interfaces and the Kuralle adapter. |
| `messaging-meta` | WhatsApp, Messenger, or Instagram through the Meta platform. |
| `engagement` | Window-safe outbound, smart send, interactive fidelity, handoff, consent, and proactive messages across channels. |

## Testing and operations

| Package | Reach for it when |
|---|---|
| `trace-ui` | Embedding a read-only trace viewer. |

`core` also exports evaluation primitives directly: `runOnce`,
`simulateConversation`, `createJudge`, and `runSimulationSuite`.

## Peer dependencies

Kuralle does not bundle a model provider. Install `ai` (Vercel AI SDK v7), `zod`,
and the provider package you use — `@ai-sdk/openai`, `@ai-sdk/anthropic`,
`@ai-sdk/google`, or `@ai-sdk/xai`.

Keep `zod` on one major version across the workspace. Mixing zod 3 and zod 4
forks `ai` into duplicate copies and produces `Tool` type mismatches.
