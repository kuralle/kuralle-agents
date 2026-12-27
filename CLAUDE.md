# CLAUDE.md

Guidance for Claude Code (claude.ai/code) in this repository.

Every architectural claim below was checked against source on 2026-12-25. Claims that could
not be verified were removed rather than left standing. If you find one that has drifted,
fix the code or fix this file — do not leave it.

General working standards live in the global `~/.claude/CLAUDE.md` and are not repeated here.

## What Kuralle is

A **TypeScript framework for building conversational AI agents** with guarded procedures,
routing, and durable tool execution. Monorepo on Bun workspaces, built on the Vercel AI SDK
(OpenAI, Anthropic, Google, xAI).

- **Agents** — one tagless primitive: `defineAgent({ id, model, instructions, tools?,
  globalTools?, procedures?, routes?, routing?, agents?, handoffs?, policy? })`. Behaviour is
  derived from which fields you populate: `procedures[]` → guarded processes, `routes` →
  triage, `agents[]` → composition.
- **Guarded Procedures** — `defineProcedure({ id, description, stateSchema, instructions, actions })`
  in `packages/core/src/harness/procedure.ts`. The model collects the state in any order through
  `<id>__update`; each action is a tool `<id>__<action>` that runs only when the state is valid,
  `canRun` returns `true`, and, with `requiresConfirmation`, the user has agreed to
  the current values (the agent's control model judges the reply). `effect` (`read` | `idempotent_write` | `non_idempotent_write`) decides how an interrupted
  call is recovered. There is no flow graph. See the
  [procedures guide](https://agents.kuralle.com/guides/procedures).
- **Turn loop** — one `ConversationLoop` runs every turn. The system prompt stays stable for prompt
  caching, and procedure state is added at the end. See the
  [harness guide](https://agents.kuralle.com/guides/conversational-harness).
- **Runtime** — `createRuntime(...)` → `Runtime`; `runtime.run({ input, sessionId })` →
  `TurnHandle` (`.events` AsyncIterable, awaitable result,
  `toResponseStream('sse' | 'ndjson')`). Orchestrates sessions, history, handoffs, streaming,
  hooks. Each conversation has one run, and `runId === sessionId`. Procedure state lives on the
  run state (`readProcedureValues`).
- **Tools** — `defineTool({ name, description, input: <zod>, execute })` creates a durable
  effect tool. `buildToolSet(...)` exposes it to the model while the durable executor runs it
  against an effect log: a finished step replays without re-executing. A call interrupted
  between execute and finalize throws `UncertainEffectError` and is not re-run until its
  outcome is recorded (or the tool sets `retryPending`).
- **Skills** — `AgentConfig.skills`: reusable `SKILL.md`-shaped procedural knowledge, disclosed
  progressively (name+description always in prompt; full body on `load_skill`; bundled resources
  on `read_skill_resource`). Four supply modes: inline `defineSkill`, a packaged directory
  (`packageSkillsDirectory` from `@kuralle-agents/fs/node`, workerd-clean, no `workspace` needed), a
  filesystem path (`fsSkillStore`, default discovery root `/.agents/skills`), or a per-tenant
  `SkillResolver`. A skill's `allowed-tools` is enforced at the tool boundary via `Policy` — but
  only once `load_skill` succeeds for that skill; it is a guard-rail for an honest model, not an
  adversarial boundary. See `/guides/skills`.
- **Policy** — `Policy.decide(req)` returns `allow` / `ask` / `deny` per tool call. Set on
  `HarnessConfig` (runtime default) or `AgentConfig` (per-agent, which is what a delegated
  read-only worker needs). `needsApproval: true` is sugar for a policy returning `ask`.
  See `/guides/policy`.
- **Sessions** — `SessionStore` interface; backends: Memory (default), Postgres,
  Durable Object SQLite.
- **Runtimes** — Node/Bun via `@kuralle-agents/hono-server`; Cloudflare Workers/Durable
  Objects via `@kuralle-agents/cf-agent`.
- **Voice** — out of scope; it lives in a separate repo. Inbound voice notes remain supported
  as multimodal audio input.

## Design rules

- **Guard actions, not conversations.** The model chooses the order of the conversation. An action
  that must not run early is a `defineProcedure` action with `canRun` or `requiresConfirmation`.
- **No control by word matching.** Behaviour must hold in every language, so do not add phrase
  lists, regular expressions, or intent keywords to the turn loop.
- **Enforce at the tool boundary, not in the prompt.** Repeatedly demonstrated under
  adversarial testing: every safety property enforced by a tool boundary held; every property
  that depended on the model recalling or finding something failed. If a rule matters, make it structural.
- **Pure dispatchers route silently by derived shape** — there is no `routing.mode`, and
  dispatch never leaks to the user.
- **Grounding is explicit if promised** — `knowledge` with `autoRetrieve: true` and a retriever the
  application supplies. Kuralle ships no vector store.
- **Tools return data.** Control results (`toolDeniedResult`, `toolErrorResult`) are the one
  exception: they carry a `message` the model reads to decide what to say next. Ordinary
  tools must not return conversational text.

## Commands

```bash
bun run build            # build all packages (topological)
bun run test             # all unit tests
bun run typecheck        # per-package examples/ trees
bun run typecheck:apps   # every app under apps/examples + apps/playground
bun run typecheck:all    # every framework tsconfig + apps + lint (the full gate)
bun run clean            # clean all builds

cd packages/<pkg> && npm run build   # build one package
```

Publish:
```bash
pnpm changeset           # describe the change
pnpm release             # version + build + publish (all packages version together)
```

## Adding a feature

1. Start in `@kuralle-agents/core` for primitives or runtime changes; types under
   `packages/core/src/types/`.
2. Update the runtime (`packages/core/src/runtime/`) or the harness
   (`packages/core/src/harness/`); keep streaming semantics stable
   (`text-delta`, tool events, `done`).
3. Add a runnable example under the package's `examples/` — and **run it live**, not just
   typecheck it.
4. Update the docs (`apps/docs/`, package READMEs, `skills/`) in the same change,
   then run `bun run docs:sync-guides` — `packages/core/guides/` is generated from
   `apps/docs/` and ships in the npm tarball.

## Gotchas — learned the hard way, all still live

- **Stale dist.** Workspace packages import each other's `dist/`, not `src/`. After editing a
  package's `src/`, rebuild before running anything that depends on it. The most common
  "my fix didn't take" false negative.
- **Version and publish *together*, never piecemeal.** `pnpm` rewrites `workspace:*` to the
  *exact* dependency version at publish time, so publishing `core@x` alone leaves dependents
  pinning the old exact version → consumers install two copies of `core` → `tsc` errors about
  "separate declarations of a private property". All publishable packages sit in one `fixed`
  group for this reason.
- **`changeset:version` runs `pnpm install`,** which creates a second copy of `agents`
  alongside Bun's and breaks `typecheck:all` with a spurious type mismatch. Run `bun install`
  before gating. False red on three consecutive releases.
- **Run examples — typecheck is not enough.** A published feature can be unreachable:
  `RecoverableToolError` shipped in 0.16.0 exported from nowhere, and only a live run caught it.
- **Prove a test discriminates.** Disable the fix, watch the test fail, restore it. Two tests
  written this week passed with their fix disabled; one regression shipped because the suite
  was not re-run before claiming done.
- **`zsh` does not word-split unquoted parameters.** `CMD=$FLAGS` passes one argv element, so
  a command invoked with `$FLAGS` silently runs with none of them. Use explicit args.
- **Never bundle a real `.env`** in a published artifact — only `.env.example`.
- **No source maps** (`.map`) in published tarballs.
- **`npm` / `wrangler` `config.load()` failure** — these CLIs error when run from *inside* a
  monorepo package dir. Run them from a neutral cwd.
- **Model preference in live tests** — the selector is `liveModel()` in
  `packages/core/test/helpers/liveModel.ts`, and it prefers **Google → xAI → OpenAI** by which
  provider key is present. To force OpenAI, clear `GOOGLE_GENERATIVE_AI_API_KEY` and `XAI_API_KEY`.
  (There is no `resolveTemplateModel`; that name was stale.)
- **A bare model string does not reach the provider it names.** `ai@7` resolves any string through
  `globalThis.AI_SDK_DEFAULT_PROVIDER ?? gateway`, so `model: 'openai/gpt-4.1-mini'` goes to the
  **Vercel AI Gateway** and fails with a billing error even when `OPENAI_API_KEY` is valid — the
  provider key is never consulted. Always pass a configured provider instance
  (`createOpenAI({ apiKey })('gpt-4.1-mini')`), which is what `liveModel()` does.
- **`packages/core/guides/` is generated — never hand-edit it.** It is built from
  `apps/docs/src/content/docs/guides/` by `scripts/sync-package-guides.ts` and ships to npm,
  so consumers read it at `node_modules/@kuralle-agents/core/guides/`. It used to be a
  hand-written second copy and drifted six weeks behind the site before anyone noticed.
  Edit the `apps/docs` source and run `bun run docs:sync-guides`; `typecheck:all` and
  `changeset:publish` both fail on a stale copy.
- **A package README that is not in `files` does not exist.** `cf-agent` shipped 120 lines of
  Cloudflare docs to nobody for several releases because its `files` array listed only
  `CHANGELOG.md` and `dist`. Check `npm pack --dry-run` when adding docs to a package.
- **An app with no `tsconfig.json` is invisible to the type gate.** `apps/examples/*` and
  `apps/playground/*` are both swept by `typecheck:all` now, but a sweep only sees configs
  that exist — one demo imported a package it never declared and nothing noticed
  until it was given one. The sweep reports such apps as `UNSWEPT`; do not ignore that line.

## Key docs

- `README.md` — onboarding · `apps/docs/` — the documentation site (Astro Starlight)
- `skills/kuralle-agents/` — the skill for coding agents building on Kuralle
  (`npx skills add kuralle/kuralle-agents --skill kuralle-agents`)
- `CONTRIBUTING.md` — monorepo dev/build/publish workflow

<!-- plandesk:start -->
@.plandesk/skill.md
<!-- plandesk:end -->

<!-- plandesk-factory:start -->
## Plan Desk Factory — default operating mode

This repository runs on the Factory workflow. On any work request:
1. **Follow the factory cycle** — the always-on [factory.md](.agents/factory/factory.md) contract governs each work item: pull → read → red gate → delegate → prove → observe → gate → ship. Bracket the session with `start_agent_run` / `complete_agent_run`; call `record_agent_progress` every cycle.
2. **Delegate implementation by default — when a worker is available.** The supervisor orchestrates; IC workers execute. Probe the dispatchers in [.agents/factory/workers/](.agents/factory/workers/) per [protocol.md](.agents/factory/protocol.md) and hand each work item to a probed worker. **If no worker is installed on this machine, do the work yourself under the same contract** — never skip the cycle just because you are the one typing, and never assume a delegation skill or worker CLI exists that this repo did not ship. Write inline without dispatch only for trivial edits, integration/conflict resolution, and review fixes under ~5 lines.
3. **Execute without pausing** — decompose the goal into verifiable moves on a harness task list (`TaskCreate` / `TaskList` / `TaskUpdate`), drive them to zero, and ship finished work without pausing for permission. The IC spine is [execution.md](.agents/factory/execution.md).
4. **Prove before done** — re-run the claimed checks per [protocol.md](.agents/factory/protocol.md); exit codes are authoritative.

New to this repo? Run `plandesk onboard` for the full Plan Desk + Factory model and the operating loop.

@.agents/factory/factory.md
<!-- plandesk-factory:end -->
