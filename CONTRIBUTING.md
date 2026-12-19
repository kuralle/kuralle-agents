# Contributing to Kuralle

This document covers monorepo setup, build/test workflows, adding features, and publishing.

---

## Setup

```bash
bun install   # monorepo root
```

Set API keys in `.env`:

```bash
OPENAI_API_KEY=sk-...
```

---

## Build

```bash
# All packages
bun run build

# Packages only
bun run build:packages

# A single package
cd packages/core && npm run build
```

**Rebuild before E2E testing.** Workspace packages import from `dist/` (compiled output), not source. After editing a package's `src/`, rebuild it before running E2E tests or packages that depend on it. Stale dist is a common source of false negatives.

---

## Test

```bash
bun run test
```

### End-to-end tests

```bash
bun test packages/e2e-tests/tests/flow-triage.test.ts             # offline, deterministic
cd packages/e2e-tests && npm run test:parallel-durability          # live OPENAI_API_KEY
```

See `packages/e2e-tests/README.md` for the full test catalog.

---

## Run examples

```bash
# Core examples
cd packages/core
npx tsx examples/agents/form-filler.ts
npx tsx examples/agents/basic-chat.ts
npx tsx examples/flows/patient-intake.ts

```

---

## Repository layout

| Path | Purpose |
|------|---------|
| `packages/` | Published packages (`@kuralle-agents/*`) |
| `apps/` | Apps and playgrounds |
| `apps/playground/` | Local test apps |
| `skills/` | Coding-agent skill, installable with `npx skills` |

---

## Adding a feature

1. Start in `@kuralle-agents/core` for primitives or runtime changes.
2. Update types in `packages/core/src/types/`.
3. Update the runtime and flow code in `packages/core/src/runtime/` and `packages/core/src/flow/` as needed.
4. Add an example in `packages/core/examples/` and run it.
5. Update `apps/docs/`, the package README, and `skills/kuralle-agents/`.
6. Run `bun run docs:sync-guides`. It regenerates `packages/core/guides/`, which you should not edit by hand.

---

## Agent CLI

`@kuralle-agents/cli` provides the `kuralle` command. It sends turns, runs simulations, reads traces, and builds file-authored agents:

```bash
kuralle send --agent ./agent.ts "Hello"
kuralle trace --help
kuralle build --help
```

Full guide: [Use the CLI from scripts and agents](apps/docs/src/content/docs/guides/cli-agent.mdx)

---

## Publish

All public packages version together (`"fixed"` in `.changeset/config.json`). Dev uses Bun; publish uses pnpm (handles `workspace:*` → exact version replacement).

```bash
# Describe the change and pick bump type
pnpm changeset

# Version + build + publish all packages
pnpm release

# Or step by step:
pnpm changeset:version    # bump versions, then update the root CHANGELOG.md and bun.lock
pnpm changeset:publish    # build + publish via pnpm
```

Use `pnpm publish -r` (not `changeset publish`) to correctly replace `workspace:*` with actual versions. Publish packages before deploying apps that depend on them — never deploy against unpublished local workspace packages.

---

## Non-negotiable rules

1. **SOP lives in flows**, not system prompts (>20 lines → move to a flow).
2. **Structured routing** when `routes` dispatch — prevents handoff leaks.
3. **Tools return data only** — transitions come from node handlers.
4. **Grounding must be explicit** — use CAG tools + auto-retrieve when you promise grounded responses.
5. **Source maps must not ship** in published packages — no `.map` files in npm tarballs.
6. **Docs must be in sync with code** — never ship a feature without updating documentation.
7. **Never bridge two shapes with a cast.** If a boundary genuinely needs both, name both types and
   quarantine a typed adapter in one boundary file. RFC-0002 is the failure case: two public stream
   unions were hidden behind `as HarnessStreamPart` / `as StreamPart`, so emitted knowledge events
   bypassed the public contract. DeepAgents' versioned protocol plus one named adapter is the
   acceptable pattern.

Full rules: `skills/kuralle-agents/references/`
