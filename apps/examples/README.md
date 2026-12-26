# Production examples

These applications are complete, text-first Kuralle systems with durable side effects, explicit approval boundaries, tests, and operating notes.

| Example | Interface | Durable substrate | Core boundary |
| --- | --- | --- | --- |
| [Release governance agent](release-governance-agent/README.md) | terminal TUI | real Git repository + local artifacts | checked, revision-bound GitHub draft releases |
| [Customer-support agent](customer-support-agent/README.md) | Next.js web + Worker API | PostgreSQL or Durable Object SQLite | signed identity, retrieval, approvals, human escalation |
| [Healthcare](healthcare/README.md) | terminal TUI | local SQLite | authenticated appointments and billing |
| [Hotel receptionist](hotel-receptionist/README.md) | terminal TUI | local SQLite + policy Markdown | verified bookings and hotel operations |
| [Postgres hacker starter](postgres-hacker-starter/README.md) | Next.js web app | local PostgreSQL + pgvector | signed identity, retrieval, memory, approvals |
| [Local Content Desk](content-agent/README.md) | terminal TUI | caller-owned local Markdown | skills, grounding, revisioned drafts and publication |
| [Commerce agents](commerce-agents/README.md) | Hono API + SSE (the Anthropic commerce blueprint's web contract) | in-process fixtures, JSON-file memory | fenced third-party data, provenance-gated carts and staged merchant changes, host approval |
| [Pharmacy workspace agent](pharmacy-rx-agent/README.md) | Next.js web + hosted CLI | Cloudflare Durable Object SQLite | per-session mounted filesystems, progressive skills, native/HTTP transports |
| [Lending outreach](lending-outreach/README.md) | Hono API + operator dashboard | local SQLite | hours, identity and templates enforced in code for Hindi/English collections and sales |
| [Lending agents](lending-agents/README.md) | HTTP API + worker | PostgreSQL | guarded promises to pay, contact limits, reply guard, person-approved lessons |

New to Kuralle? Start with the [booking agent](booking-agent/README.md), the finished code from the [101 tutorial](https://agents.kuralle.com/blog/building-agents-with-kuralle-101/).

The examples use the conversation loop in Kuralle Core.
