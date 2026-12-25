# Wave 3 — Radical Workspace Pruning & Conversational Harness Architectural Redesign

> **Principle (Zero Tech Debt):** Rework Kuralle as if the Conversational Harness vNext existed from day one.
> Delete every unused legacy store, adapter, compatibility shim, dual-shape branch, and dead DAG residue.
> Embrace clean breaking changes — no patches, no band-aids, no tombstones.

---

## 1. Current Baseline (Post-Wave 2, Commit `346b157b`)

| Scope | `main` (Pre-Wave 1) | Post-Wave 2 (`346b157b`) | Wave 3 Target |
|---|---:|---:|---:|
| Workspace packages | 28 packages | 28 packages | **15 packages** (−13 deleted) |
| `packages/*/src` LOC | 93,362 LOC | 78,076 LOC | **< 46,000 LOC (>50% total cut)** |
| `packages/core/src` LOC | 39,944 LOC (327 files) | 25,871 LOC (229 files) | **< 18,000 LOC (>55% core cut)** |
| `packages/**/*.ts` LOC (src + test + examples) | 193,003 LOC | 168,038 LOC | **< 95,000 LOC (>50% total TS cut)** |
| `apps/playground` demos | 9 apps | 9 apps | **2 Cloudflare DO apps** (`fs-demo-cf`, `pharmacy-rx-agent`) |

---

## 2. Phase 3.1 — Workspace & Legacy Package Pruning

### Packages Deleted (13 Packages)
| Package | Src LOC | Test LOC | Why Deleted |
|---|---:|---:|---|
| `packages/upstash-store` | 316 | 113 | 0 callers; legacy vector store adapter |
| `packages/vectorize-store` | 351 | 109 | 0 callers; unused Cloudflare Vectorize adapter |
| `packages/lancedb-store` | 299 | 41 | Only legacy playground `acme-support-agent` |
| `packages/redis-store` | 1,671 | 555 | Only legacy playground `rag-demo`; CF DO SQLite + Postgres are the canonical stores |
| `packages/rag-loaders` | 557 | 59 | Only legacy playground `acme-support-agent` |
| `packages/tools` | 368 | 53 | Only legacy playgrounds `cag-demo`/`rag-demo` |
| `packages/rag` | 5,093 | 3,220 | Heavyweight standalone RAG framework; only used by deleted vector stores + 1 example (`customer-support-agent` which only needed 35-line BM25) |
| `packages/analytics-sdk` | 792 | 210 | Only 1 unrun script in `e2e-tests`; not part of harness |
| `packages/eval` | 550 | 0 | 0 tests; stale duplicate of simulation eval |
| `packages/tui` | 831 | 386 | 0 callers; unused Ink terminal UI |
| `packages/widget` | 640 | 151 | 0 callers; unused embed widget |
| `packages/create-kuralle-agents` | 169 | 0 | 0 callers; stale pre-vNext DAG scaffolder |
| `packages/e2e-tests` | 0 | 421 | Dead `postcall-audit` scripts referencing deleted `analytics-sdk`/`eval`; harness tests live in `core/test/core-harness/` |

Also in Phase 3.1:
- Delete `packages/postgres-store/src/PgVectorStore.ts` (0 app callers; removes `@kuralle-agents/rag` dependency).
- Replace `BM25Index` import in `apps/examples/customer-support-agent/src/knowledge.ts` with a 35-line local lexical scorer.
- Delete 7 legacy playground scratch demos (`apps/playground/{rag-demo,cag-demo,acme-support-agent,langfuse-demo,fs-demo-vercel,pi-driver-stress,_shared}`, `clean-doctors.ts`, `tools.ts`). Keep `fs-demo-cf` and `pharmacy-rx-agent` (Cloudflare DO demos).
- Update `package.json`, `scripts/build-packages.sh`.

### Surviving 15 Core Platform Packages
1. `@kuralle-agents/core` — Conversational Harness runtime (`defineAgent`, `defineProcedure`, `defineTool`, `createRuntime`, `AtomicEffectLedger`)
2. `@kuralle-agents/cf-agent` — Cloudflare Durable Objects moat (`KuralleAgent`, `DoEffectLedger`, `SqlRunStore`, `SqlSessionEventLog`, `BridgeSessionStore`, `KuralleThreadAgent`)
3. `@kuralle-agents/hono-server` — Edge/Node HTTP + SSE + OpenAI-compat server router
4. `@kuralle-agents/fs` — Virtual read-only/sandboxed policy & workspace FS (Node + Workers)
5. `@kuralle-agents/deployment` — Immutable agent artifacts & versioned capability binding
6. `@kuralle-agents/postgres-store` — Canonical relational store for Node/Docker deployments
7. `@kuralle-agents/messaging` — Omnichannel inbound/outbound messaging pipeline
8. `@kuralle-agents/messaging-meta` — WhatsApp / Instagram / Messenger adapters
9. `@kuralle-agents/engagement` — Channel window policies & template strategist
10. `@kuralle-agents/http-client` — Shared Workers-compatible HTTP client
11. `@kuralle-agents/mcp` — Model Context Protocol client (Workers-compatible)
12. `@kuralle-agents/plugins` — Agent Plugin loader (Workers-compatible)
13. `@kuralle-agents/client` — Client SDK
14. `@kuralle-agents/cli` + `@kuralle-agents/trace-ui` — Developer CLI & trace viewer
15. `@kuralle-agents/commerce` — Domain commerce toolkit (used by `agentic-commerce-assistant`)

---

## 3. Phase 3.2 — Zero-Caller Core Subsystems & Complete Legacy/DAG Residue Purge

Delete every dead subsystem, compatibility shim, and leftover DAG type in `packages/core/src/` (and update downstream callers cleanly):
- **Dead subsystems:** `channels/` (122L), `conversations/` (88L), `outcomes/` (86L) + `runtime/outcomeMarking.ts` (77L) + `Runtime.markOutcome` + dead `/outcomes` route in `hono-server`, `runtime/goals.ts` (216L), `eval/{EvalRunner,scoring,types}.ts` (295L), `tools/http.ts` + `http.types.ts` (340L), `tools/fs/createShellTool.ts` (115L), `runtime/InMemoryRetrievalCache.ts` (80L), `runtime/citations/` (81L), `runtime/WorkingMemory.ts` (33L), `capabilities/RefinementCapability.ts` (23L), `testing/` (267L), `memory/extract/testing.ts` (208L).
- **Legacy compatibility shims:**
  - `runtime/channels/inputBuffer.ts` (63L — `__v2_pendingUserInput` from removed DAG `awaitUser`)
  - `runtime/durable/findUnresumableRuns.ts` (49L) & `effectKeyVersion.ts` (16L)
  - `runtime/stripSystemRoleMessages.ts` (156L → 20L strict `rejectSystemRoleInCallerMessages` only; zero legacy migration heuristics)
  - `tools/Tool.ts` deprecated `createTool` / `createToolWithFiller` + `defineTool.ts` deprecated `filler` / `estimatedDurationMs` aliases
- **Complete DAG/flow ghost removal across the wire & stores:**
  - `types/stream.ts`: Delete `flow-enter`, `flow-end`, `node-enter`, `node-exit`, `flow-transition` payloads & channel mappings.
  - `TraceRecorder.ts` & `ai-sdk/uiMessageStream.ts` & `types/trace.ts`: Delete `currentFlow`, `activeFlow`, `node-enter`, `node-exit`, `flow-enter`, `flow-end`, `flow-transition`.
  - `runtime/durable/types.ts`, `openRun.ts`, `SessionRunStore.ts`, `SqlRunStore.ts`, `PostgresRunStore.ts`: Delete `RunKind`, `runKind()`, `activeFlow`, `activeNode`, `flowName`, `effectKeyVersion`, `findLegacySignalRun`. Every run is a single canonical conversation run (`runId === sessionId`).

---

## 4. Phase 3.3 — Conversational Harness Core Redesign & Test/Example Pruning

### Target Core Architecture
```
User Turn (HTTP / WS / CF DO / WhatsApp)
  └─ Runtime.run() [~450L, single canonical conversation run per sessionId]
       ├─ openRun() [~140L, zero RunKind / legacy-signal branching]
       ├─ createRunContext() [~320L, zero resetCallsites / ctx.sleep / finishImperative / legacy reserveSteps]
       ├─ hostLoop() [one prompt-cached streaming loop]
       │    ├─ Stable Head: [sorted tools, base instructions + procedure catalog + skill catalog]
       │    └─ Volatile Tail: [active procedure state/SOP, working memory, retrieval, system notes]
       ├─ Guarded Procedures (defineProcedure)
       │    └─ Tool-boundary Zod validation, canRun, Turn-Boundary Confirmation Latch, Policy/HITL, Durable Effect Ledger
       └─ closeRun() + post-turn compaction & background extraction
```

### Heavyweight Test & Example Pruning
- Delete `packages/core/test/audit-validation/` historical bug-archive files & `audit-validation/live/` (1,711L) that duplicate core unit tests or test retired architecture.
- Delete all unit tests exclusively covering deleted legacy subsystems (`channels`, `conversations`, `goals`, `outcomes`, `eval/EvalRunner`, `http-tool`, `legacy-strip-hardening`, `find-unresumable-runs`, `inputBuffer`, `shell-tool`, `streamFixture`, etc.).
- Prune stale pre-vNext scratch examples in `packages/core/examples/` (4,891L → keep canonical `latency-bench/` + core reference examples only).

---

## 5. Verification Gates (Every Phase)
1. `bun run build:packages` — exit 0
2. `bun run typecheck:all` — all surviving tsconfigs + apps + `check-no-raw-tool-execute` + `check-provenance` + `sync-package-guides --check` + `eslint` (0 errors)
3. `bun run test` — all surviving workspaces + Cloudflare `workerd` `vitest-pool-workers` suites
4. Production café benchmark (`PAIRS=5 MODEL_MS=25 bun packages/core/examples/latency-bench/conversation.ts`)
