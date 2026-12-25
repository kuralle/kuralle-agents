# Ways to author a Kuralle agent

Every mode produces the same thing at runtime: an `AgentConfig` the runtime
executes. They differ in who authors it, when it is fixed, and what happens on a
change. Pick by that, not by taste.

## 1. TypeScript `defineAgent`

The default. You write the agent in code, and the deploy pipeline ships it.

```typescript
import { defineAgent, createRuntime } from '@kuralle-agents/core';

const agent = defineAgent({ id: 'support', instructions: '…', model, tools });
const runtime = createRuntime({ agents: [agent], defaultAgentId: 'support' });
```

Choose it when you own the repository and a code deploy is an acceptable way to
change behavior. Everything else in this file is a way to relax that last
condition.

Guides: [agents](https://agents.kuralle.com/guides/agents),
[build-an-agent](https://agents.kuralle.com/guides/build-an-agent).

## 2. Copy an example application

The applications under `apps/examples/` are complete: agent, stores, identity, and
deployment files. Copy one when you start a new project, then change it as mode 1.
Kuralle does not ship a project generator.

Catalogue: [examples](https://agents.kuralle.com/examples/).

## 3. Agent folder compiled to an artifact

Author declarative behavior as a folder, then compile it into an immutable,
content-addressed Agent Artifact.

```text
agent/
  instructions.md        # required
  agent.json             # identity, model, limits — serializable fields only
  flows/refund.ts        # Guarded Procedures; default export, id = file name
  skills/<name>/SKILL.md # progressively disclosed procedures
  references/            # read-only mount
  workspace/             # seed copied into each thread's private workspace
```

```bash
kuralle build --agent ./agent --target node \
  --default-model openai/gpt-6-luna --host ./deployment.node.ts --out ./.kuralle
kuralle start --app ./.kuralle/node/server.mjs
```

Production binds the artifact to a Runtime Revision and pins that exact pair to
each conversation thread. Activating a new release affects new threads only; a
live conversation does not silently move.

The artifact stores a reference to each procedure, and the host supplies the code
in its `procedures` registry. A `.flow.json` file fails the build. The compiler
also rejects recognizable credentials, so resolve secrets
in the host runtime instead.

Choose it when a deployment must be reproducible and auditable, and when a
conversation must not change agent version mid-thread.

Guide: [file-authored-agents](https://agents.kuralle.com/guides/file-authored-agents).
Runnable example: `apps/examples/file-agent-chat`.

## 4. Database-backed definitions

Store agent definitions in your own database and load them per request. The
`@kuralle-agents/deployment` package supplies canonical agent revisions,
releases, and thread pins. The guide ships a canonical Postgres migration and
adapter patterns for Prisma, Drizzle, Neon, and Cloudflare.

Choose it when end users or operators author agents at runtime, and when you
need a control plane separate from the data plane.

Guides:
[agent-definitions-database](https://agents.kuralle.com/guides/agent-definitions-database),
[agent-builder-react](https://agents.kuralle.com/guides/agent-builder-react)
for the form-to-artifact flow with compare-and-swap and a preview pane.
Runnable example: `apps/examples/agent-builder`.

## Adding capabilities: Agent Plugins

A capability bundle someone else published, loaded at runtime with
`loadAgentPlugin` from `@kuralle-agents/plugins`. A plugin carries skills
and MCP servers. It carries no model and no policy.

The plugin `skills/` directory looks identical to the one in a file-authored
agent, and the two are easy to confuse:

| | Agent folder (mode 3) | Agent Plugin |
|---|---|---|
| Defines | The agent: instructions, model, limits | A capability bundle |
| Authored by | You | A third party |
| Bound at | Compile time, immutably | Runtime |
| A broken part | Fails the build outright | Is isolated, not fatal |

They compose. An agent authored in mode 3 can load plugins, and both supply
skills through the same `SkillStoreLike`.

Guide: [plugins](https://agents.kuralle.com/guides/plugins).

## How the modes compose

Modes 1 to 4 are alternatives: each produces the agent definition. Plugins are
additive, so any mode can load them.

A common production shape: mode 4 owns the definition, mode 3 compiles each
revision into an artifact, and plugins supply vendor integrations. Procedures are
always code. When operators must change a rule without a deploy, read the rule's
values from your database in the action, not from the prompt.
