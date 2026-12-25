# Kuralle guides

These guides are generated from the documentation site and match the version of
`@kuralle-agents/core` you installed. The same pages are published at
<https://agents.kuralle.com>, where they always describe the latest release.

Read in this order for a full picture; jump straight to a page to solve one task.

1. [Quickstart](./quickstart.md) — Install Kuralle, define an agent with a tool, stream a reply, and connect a React chat UI.
2. [Build an Agent (from idea to production)](./build-an-agent.md) — A conversational walkthrough — start with an idea, grow it into a real Kuralle agent, then deploy it to Node, Cloudflare, or Vercel.
3. [Conversational Harness](./conversational-harness.md) — How Kuralle divides work between the model and code, what happens in one turn, and which guarantees hold when the model is wrong.
4. [Agents](./agents.md) — Define an agent with instructions, tools, procedures, routing, memory, and knowledge using defineAgent.
5. [Tools](./tools.md) — Define typed tools, control how they run, and make remote writes safe to recover.
6. [Guarded Procedures](./procedures.md) — Define a multi-step process with a state schema, preconditions, and confirmation, using defineProcedure.
7. [Routing & Handoffs](./routing.md) — Send a conversation to the right agent with routes and handoffs, without showing the transfer to the user.
8. [Tool Policy](./policy.md) — Decide in code whether each tool call runs, asks a person, or is refused.
9. [Durable Execution](./durable-execution.md) — Prevent repeated side effects, recover interrupted tool calls, and pause a conversation for approval.
10. [Sessions & State](./sessions.md) — Save conversation history and procedure state with the memory, Postgres, or Durable Object session stores, or your own.
11. [Memory](./memory.md) — Give agents durable working memory that persists across sessions, plus semantic recall.
12. [Knowledge & Retrieval](./knowledge.md) — Answer from your own documents by connecting a retriever to the runtime, and choose whether Kuralle or the model starts each search.
13. [Skills](./skills.md) — Anthropic-style Agent Skills — SKILL.md knowledge an agent loads on demand via progressive disclosure.
14. [Workspace](./workspace.md) — Give an agent a portable filesystem — read and write files, load SKILL.md skills, consume Open Knowledge Format bundles, and persist it all across restarts on Node or Cloudflare.
15. [Agent Plugins](./plugins.md) — Load third-party Agent Plugins — plugin.json, skills/, and optional mcp.json — with partial failure isolation.
16. [MCP](./mcp.md) — Connect Model Context Protocol servers from Agent Plugins — remote transports on Workers, stdio on Node, Policy-gated execution, and schema disclosure budgets.
17. [Multimodal Input](./multimodal.md) — Send images, documents, and voice notes — not just text — to a Kuralle agent, across web, messaging, and Cloudflare.
18. [File-authored Agents](./file-authored-agents.md) — Compile an agent folder into an immutable deployment and serve it on Node.js or Cloudflare.
19. [Agent Definitions in Your Database](./agent-definitions-database.md) — Own agent-definition schema and migrations in Postgres, Prisma, or Drizzle, and run the agents on Cloudflare.
20. [Build an Agent Builder in React](./agent-builder-react.md) — Build a multi-tenant agent builder UI on React — drafts, publishing, releases, live preview streaming, and deploying the result to Node or Cloudflare.
21. [Engagement & Messaging](./engagement.md) — Window-safe omnichannel bots with WhatsApp, Instagram, and web chat on one runtime.
22. [Observability](./observability.md) — Structured traces for every run — evals with runOnce, durable trace storage, OTLP/Langfuse export, and an embeddable trace viewer.
23. [Deployment](./deployment.md) — Serve Kuralle agents on Node.js, Bun, or Cloudflare Workers, and stream turns to web clients.
24. [Agent CLI](./cli-agent.md) — Drive Kuralle agents from scripts and other agents with the kuralle JSON contract.
