# Templates

Start a new Kuralle project from a template with create-kuralle-agents.

The fastest way to start is from a template. `create-kuralle-agents` scaffolds a working project — no clone, no boilerplate to wire up.

## Create a project

1. Run the scaffolder. It fetches a template from the open-source [`kuralle/starter`](https://github.com/kuralle/starter) repo, sets your project name, and prints the next steps.

   ```bash
   npm create kuralle-agents@latest my-app
   ```

   Or pick the template up front:

   ```bash
   npm create kuralle-agents@latest my-app --template nextjs-chatbot
   ```

2. Install and run.

   ```bash
   cd my-app
   npm install
   cp .env.example .env   # add your OPENAI_API_KEY
   npm run dev
   ```

With no arguments, the CLI asks where to create the project and which template to use.

> **How it works**
>
> Templates live in the public [`kuralle/starter`](https://github.com/kuralle/starter) repo. The CLI downloads the one you pick with [`@bluwy/giget-core`](https://github.com/bluwy/giget-core) — the same downloader `create-hono` uses — pinned to a fixed revision. Templates use Kuralle 0.27.1 and AI SDK 7, with their own `package.json` and lockfile. Browse or contribute templates there.

## Templates

| Template | What it is |
| --- | --- |
| `nextjs-chatbot` | A Next.js chat app wired to a Kuralle agent — streaming chat UI, thread history, and persistence through Kuralle `SessionStore` (in-memory by default, Postgres when `POSTGRES_URL` is set). |
| `whatsapp-bot` | A WhatsApp bot for your own Cloud API number. Outside the 24-hour window it holds back free-form messages. Redis is optional. |
| `restaurant-order` | An order-taking agent built with flows: a branching menu, a confirmation step, and order placement. |
| `campus-bot` | A university assistant that routes to academic advising, financial aid, and wellbeing specialists. |
| `cedar-health` | A clinic assistant that verifies identity before it uses any patient-specific tool. |
| `chief-of-staff` | An assistant for one leader: communications, meeting briefs, and commitment tracking. |
| `hearth-bot` | Support for a meal-kit subscription, with separate tools for each specialist. |
| `knowledge-worker` | A personal assistant that routes to researcher, drafter, and summarizer specialists. |
| `ops-bot` | An internal IT and HR bot: one agent over Okta, Notion, and Linear tools. |

## What you get

Every template is a complete, runnable project:

- Kuralle already wired — `defineAgent` + `createRuntime`, ready to extend.
- A real example of the pattern it demonstrates (chat UI, persistence, flows, or triage).
- `.env.example` listing the keys you need.

Edit `lib/kuralle/` (or the equivalent) to change the agent, add tools, or attach a flow — see the [Agents](./agents.md), [Flows](./flows.md), and [Tools](./tools.md) guides.
