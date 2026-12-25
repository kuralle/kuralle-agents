# Conversational Harness vNext — Master Plan (Verbatim)

> Branch: `feat/conversational-harness-vnext`
> Execution order: **Design → Spike/Prototype → Finalize Designs → Execute Wave 1 → Execute Wave 2**

---

## 1. What open-source harnesses learned by deleting 80–90% of their code

Across the four biggest harness-engineering case studies of 2025–2026, the exact same pattern showed up every time:

1. **Vercel (*"We removed 80% of our agent's tools"*)** — Stripped bespoke routing, pre-validation pipelines, and specialized tools down to a handful of composable primitives over clean context. Task success jumped from **80% → 100%**, latency dropped **3.5×**, and token use fell **37%**.
2. **Mario Zechner's *Pi*** — Rejected "spaceship" frameworks with hidden prompt injection, opaque classifiers, and dozens of tools. Core harness = **one loop + tiny tool surface + explicit append-only session log + zero hidden magic**. Higher pass rates and ~3× less context bloat per turn.
3. **Manus (*"Context Engineering for AI Agents"*)** — Rebuilt their harness four times by *deleting* orchestration layers. Their #1 production lever wasn't a smarter router — it was **KV/prompt-cache hit rate**:
   - **Never swap/remove tool definitions mid-conversation** (it invalidates the entire prefix cache — which Kuralle currently does on every `collect` node via `toolScope: 'closed'`!).
   - **Project state at the tail of context** (compact structured state block after the cache breakpoint) so the model stays on track without a rigid state machine choking its speech.
   - **Keep tool errors in context** so the model self-corrects inline instead of running silent retry sub-loops.
4. **Anthropic (*"Building Effective Agents"*) & OpenAI Agents SDK** — One transparent loop + typed tools beats opaque multi-stage graphs because when something fails, you know immediately whether it was the model or a tool boundary, not an invisible interaction between 5 framework subsystems.

**The Bitter Lesson for conversational agents:** Half of Kuralle's codebase was built to babysit 2024 models that forgot steps, hallucinated enums, and broke on asides. With modern models, that babysitting layer *is* the bottleneck.

---

## 2. Is *"SOP in flows, enforce at tool boundary"* a blocker?

**Split that rule in half.** One half is timeless gold; the other half *is* a blocker.

- **KEEP (Gold): *"Enforce at the tool boundary, not in the prompt."***
  Even a 2028 model is probabilistic. You never trust a prompt with a refund, booking, or payment. Deterministic code MUST enforce:
  - Zod/schema validation before committing business state
  - Preconditions (`submit_order` fails in code if `confirmed !== true` or required fields are invalid)
  - Policy & HITL approvals (`allow` / `ask` / `deny`)
  - Durable effect journaling (crash-safe idempotency + `UncertainEffectError` — never double-charge)

- **RETHINK (The Blocker): *"SOP in imperative node-by-node flows (`reply` / `collect` / `decide` / `runFlow`)."***
  **Human conversations are not DAGs.** A real customer on WhatsApp says: *"Make it 2 lattes for Friday, are you open at 8am, and can I pay by card?"* — possibly switching between English and Sinhala/Tamil mid-sentence.
  An imperative flow graph (`runFlow` → `collectUntilComplete` → `collectDigression` → `confirmParse`) has to fight that message at every turn. Look at the cost inside our own repo: `flow/` (3,047 lines) + `flows/` (5,655 lines) = **8,702 lines** (22% of `core`), and it generated the majority of our hardest edge-case bugs (`digression`, `flow-opener`, `flowStack` parking, `turnInputConsumed`, `FlowDriftError`, `confirmParse`, `slotResolution`).

**The upgrade (what replaces imperative flows without losing determinism):**
**Guarded Procedures (State Schema + Tool Preconditions + Markdown SOP)** — closer to how Sierra works under the hood, with Pi-level simplicity:
- You declare a **state schema** (Zod), **guarded action tools** (with deterministic preconditions/policies), and concise **SOP instructions**.
- The harness projects `{ currentStage, validatedState, missingFields, pendingApproval }` into a compact volatile block at the tail of context.
- **One streaming LLM loop** handles 100% of language, nuance, multilingual replies, corrections, confirmations, and side questions — calling `update_state` + domain tools in parallel.
- The **harness** enforces every business invariant at the tool boundary (rejecting premature/invalid writes, running deterministic backend side effects once preconditions pass, and durably suspending on approvals/webhooks).

---

## 3. Where we can literally delete 50%+ of `packages/core` right now

Right now the monorepo is **~85,000+ lines across 27 packages**, and `packages/core/src` alone is **39,681 lines across 326 files** with a **777-line `index.ts`** (~1,700+ exports). Meanwhile, our actual model loop (`ConversationLoop.ts`) is **114 lines**.

Concrete cut list measured directly from the codebase:

| Cut Bucket | Exact Paths | Lines | Status / Why |
| --- | --- | ---: | --- |
| **1. Dead / zero-consumer v1 subsystems** | `packages/core/src/prompts/` (2,288L), `persona/` (222L), `foundation/` (123L), `extraction/` (50L), `callbacks/`, `authoring/` | **~2,700 L** | **Zero runtime callers.** `prompts/` is only referenced as a type union in `agentConfig.ts`; `persona/` is only used by `prompts/`. Safe immediate deletion. |
| **2. Retired v1 capabilities** | `packages/core/src/capabilities/` (`LivePromptAssembler`, `ExtractionCapability`, `RefinementCapability`, `PassThrough`, `adapters/gemini.ts`) | **~1,050 L** | Leftovers from the removed Gemini-live / v1 voice architecture. |
| **3. Non-kernel bloat inside `core`** | `packages/core/src/eval/` (598L — duplicates `packages/eval`), `flows/authoring/`, `flows/definition/` (JSON flow DSL, repair engine, serializer, `validated: false` adapter) | **~6,250 L** | Authoring studios, JSON DSLs, and eval runners should not live inside a runtime kernel. |
| **4. Imperative flow engine + all regex/wordlist NLP** | `packages/core/src/flow/` (`runFlow`, `collectUntilComplete`, `collectDigression`, `slotResolution`, `confirmParse`, `choiceMatch`, `extraction`) + `runtime/select.ts` + `runtime/channels/extractionTurn.ts` + `runtime/hostControlGuard.ts` + `runtime/channels/streaming/SentenceAggregator.ts` | **~4,000+ L** | Replaced by ~500 lines of guarded state tools + single cached `ConversationLoop`. |
| **5. Runtime & barrel bloat** | Consolidate `Runtime.ts` (1,678L), `ctx.ts` (898L), `openRun.ts` (455L), deprecated aliases (`hostSelect`, `selectHostTarget`, `applyAnthropicCacheControl`), unused `voiceMode`/`truncateAt` | **~5,000+ L** | One compiled `Agent` IR, one turn lifecycle, <50 clean public exports instead of 1,700. |
| **6. Cloudflare adapter duplication** | In `packages/cf-agent` (4,137L): delete `OrchestrationStore`, `BridgeSessionStore` cloning, `kuralle_http_interrupts`, manual alarm `startRunSweeper`, per-message `buildRuntime()` | **~1,500–2,000 L** | Let `AIChatAgent` own messages/streams, use 1 DO SQLite `transactionSync` domain, and let Agents SDK fibers own turn recovery. |

**Bottom line:** `packages/core` drops from **~39,700 lines → ~10,000–15,000 lines** (with the actual hot-path conversational kernel under **~3,500 lines**) — **over 60% deleted**, faster, and natively multilingual.

---

## 4. Kuralle's Real Moat

> **Kuralle = The open-source, Cloudflare-native transactional conversational harness — "Sierra's transactional safety + Cloudflare Durable Objects' edge actor runtime + Pi's radical minimalism."**

Four combined properties that no other TS framework nails cleanly:

1. **Transactional safety without conversational straitjackets** — Coding agents can `git revert`; customer-facing agents **cannot un-charge a card, un-book a table, or un-send a WhatsApp message**. Kuralle gives you durable effect journaling (replay + explicit `UncertainEffectError`), tool-boundary policy/HITL approvals, and schema-guarded state transitions while letting the LLM speak freely in any language.
2. **Cloudflare Durable Objects as the first-class actor runtime** — 1 conversation = 1 Durable Object with co-located synchronous SQLite (`transactionSync`), WebSocket hibernation, native alarms/wakes, and Agents SDK fibers. Zero Redis locks, zero connection-pool bottlenecks, sub-millisecond harness overhead, ~$0 idle cost across millions of open threads.
3. **Real customer-messaging physics built into the kernel** — Inbound message coalescing & superseding (`TurnCoordinator`), durable suspend/resume across hours-long webhooks or manager approvals, prompt-cache-first context layout, and delivery-truth accounting.
4. **Small enough to read in an afternoon** — No regex/wordlist magic, no hidden classifier calls, no 27-package bloat. Every turn emits one clean trace that replays straight into a multilingual eval.

---

## 5. Execution Waves

### Phase 0 — Design, Spike/Prototype, and Design Finalization (First!)
1. Run `knip` and dependency/caller audit to lock down every safe Wave 1 deletion and consumer migration.
2. Inspect exact installed `@cloudflare/ai-chat` and `agents` SDK fiber APIs (`runFiber`, `stash`, `onFiberRecovered`, `AIChatAgent`) + DO SQLite `transactionSync`.
3. Write detailed designs for **Wave 1** (dead-code & bloat deletion) and **Wave 2** (Conversational Harness vNext + Cloudflare DO fast-path).
4. **Spike / Prototype Wave 2** against the café conversation + multilingual / mixed-intent / negation / aside / HITL / crash-recovery scenarios, measuring:
   - LLM call count per turn & per conversation
   - First-visible-text latency & total turn latency
   - Prompt-cache prefix stability (byte-identical `[tools + stableSystem]` across every turn)
   - Storage op count (sync DO SQLite vs current multi-store writes)
   - Multilingual accuracy (Sinhala, Tamil, Spanish, Arabic, Singlish/Tanglish, negation, mixed intent)
5. **Finalize the designs** with spike findings before executing Wave 1 and Wave 2.

### Wave 1 — Pure Dead-Code & Bloat Deletion (Zero Behavior Regressions)
- Run `knip` and remove dead/zero-consumer v1 subsystems (`prompts/`, `persona/`, `foundation/`, `extraction/`, `callbacks/`, `authoring/`, retired `capabilities/`, duplicate `core/src/eval/`, deprecated shims & unused flags like `voiceMode`, `truncateAt`, `hostSelect`, `selectHostTarget`).
- Clean unused dependencies and tighten `packages/core/src/index.ts`.
- Verify `bun run build`, `bun run test`, and `bun run typecheck:all` stay 100% green.

### Wave 2 — Conversational Harness vNext + Cloudflare Fast-Path
- Remove all regex/wordlist NLP (`confirmParse`, `slotResolution`, `choiceMatch` keyword matcher, `looksLikeOffScriptQuestion`, `hasQuestionMark` gating, English `SentenceAggregator` rules, English-only `safetyScanner` heuristics where replaced by tool-boundary policy). Keep structured `selection.id` clicks and format/security validators (`piiGuard`, `scrubSecrets`).
- Implement **Guarded Procedures / State-Projected Single-Loop Harness** inside `ConversationLoop`:
  - Stable `[tools + stableSystem]` prefix (unbroken prompt cache + fix `promptCache.ts` for `gpt-6-*`).
  - Compact volatile state projection at the tail of context.
  - Typed harness state/transition tools with schema + precondition + policy + durable effect enforcement at the tool boundary.
  - Eliminate multi-call pre-classifiers (`select.ts`), prose-discarding silent extraction (`extractionTurn.ts`), and hardcoded English asks.
- Collapse `packages/cf-agent` onto Cloudflare-native primitives:
  - Warm compiled harness cached per Durable Object (stop rebuilding `Runtime` per `onChatMessage`).
  - Single DO SQLite `transactionSync` domain (`kuralle_state` + `kuralle_effects`) alongside `AIChatAgent` messages.
  - Agents SDK fibers (`runFiber` / `stash` / `onFiberRecovered`) replacing manual leases, `OrchestrationStore`, `kuralle_http_interrupts`, and alarm sweepers.
  - Remove remaining `node:crypto` imports in `packages/core/src` for 100% `workerd`-native core.
- Prove with multilingual, mixed-intent, crash-recovery, and Cloudflare workerd test suites + paired latency benchmarks.
