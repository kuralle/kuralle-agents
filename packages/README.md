# Kuralle Packages

The published packages that make up Kuralle — a TypeScript framework for building conversational AI agents with structured flows, routing, and durable tool execution.

New here? Start from a template:

```bash
npm create kuralle-agents@latest my-app
```

Then read the [documentation](../apps/docs) and the [root README](../README.md). Each package's own `README.md` has its install + usage details.

## Core

| Package | Description |
|---------|-------------|
| [`@kuralle-agents/core`](core) | Runtime, agents, flows, tools, sessions — the framework core. |
| [`@kuralle-agents/hono-server`](hono-server) | Hono router to host `createRuntime()` over HTTP, SSE, and WebSocket. |
| [`@kuralle-agents/cf-agent`](cf-agent) | Cloudflare Workers / Durable Objects integration. |

## Tools & RAG

| Package | Description |
|---------|-------------|
| [`@kuralle-agents/tools`](tools) | CAG tools (retrieve + answer) for grounded responses. |
| [`@kuralle-agents/rag`](rag) | RAG primitives — knowledge sources, chunkers, retrievers. |
| [`@kuralle-agents/rag-loaders`](rag-loaders) | Document loaders for RAG pipelines (ingestion-time only). |

## Session & vector stores

| Package | Description |
|---------|-------------|
| [`@kuralle-agents/redis-store`](redis-store) | Redis-backed `SessionStore` (also supports Upstash). |
| [`@kuralle-agents/postgres-store`](postgres-store) | PostgreSQL-backed `SessionStore`. |
| [`@kuralle-agents/upstash-store`](upstash-store) | Upstash Vector `VectorStore` (edge/serverless). |
| [`@kuralle-agents/lancedb-store`](lancedb-store) | LanceDB `VectorStore` (Node/Bun). |
| [`@kuralle-agents/vectorize-store`](vectorize-store) | Cloudflare Vectorize `VectorStore` (Workers). |

## Voice

| Package | Description |
|---------|-------------|
> **Voice is out of scope.** Cascaded voice and telephony transports (`livekit-plugin`, its transports, `transport-base`) live in **[kuralle/kuralle-livekit](https://github.com/kuralle/kuralle-livekit)**. Provider-native speech-to-speech (`realtime-audio`, `voice-protocol`) has been removed. Kuralle is text-first.

## Messaging

| Package | Description |
|---------|-------------|
| [`@kuralle-agents/messaging`](messaging) | Messaging-platform interfaces and the Kuralle adapter. |
| [`@kuralle-agents/messaging-meta`](messaging-meta) | Meta platform clients — WhatsApp, Messenger, Instagram. |
| [`@kuralle-agents/widget`](widget) | Embeddable chat widget. |

## Tooling & SDKs

| Package | Description |
|---------|-------------|
| [`create-kuralle-agents`](create-kuralle-agents) | Project scaffolder — `npm create kuralle-agents@latest`. |
| [`@kuralle-agents/eval`](eval) | Deterministic conversation replay + assertions for transcripts. |
| [`@kuralle-agents/analytics-sdk`](analytics-sdk) | Type-safe SDK for sending analytics events. |
| [`@kuralle-agents/http-client`](http-client) | Generic HTTP client — retry, rate limiting, error classification. |

---

All `@kuralle-agents/*` packages version together and publish via `pnpm release`. See [CONTRIBUTING.md](../CONTRIBUTING.md) for the dev/build/publish workflow.

## Resources

- [Documentation](../apps/docs)
- [GitHub](https://github.com/kuralle/kuralle-agents)

## License

MIT
