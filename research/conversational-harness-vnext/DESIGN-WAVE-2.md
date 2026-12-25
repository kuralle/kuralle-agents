# Wave 2 Design — Conversational Harness vNext + Cloudflare DO Fast-Path (FINALIZED — SPIKE-VERIFIED)

> **Status:** Finalized v1.0 — verified by passing spike ([spike/harness.ts](./spike/harness.ts), [spike/spike.test.ts](./spike/spike.test.ts), [spike/benchmark.ts](./spike/benchmark.ts)) and exact `@cloudflare/ai-chat@0.13.0` / `agents@0.37.1` type declarations.
> **Moat:** Open-source, Cloudflare-native transactional conversational harness — Sierra's tool-boundary safety + Cloudflare Durable Objects' edge actor runtime + Pi's radical minimalism.

---

## 1. Spike Verification Results (Head-to-Head vs Current Kuralle)

Measured on the exact 5-turn café conversation (`packages/core/examples/latency-bench/conversation.ts` vs `research/conversational-harness-vnext/spike/benchmark.ts`):

| Metric (5-turn café conversation) | Current Kuralle Baseline | Harness vNext Spike v0.2 | Delta |
| --- | ---: | ---: | --- |
| **Storage ops (5 turns)** | **83 ops** (29 reads, 54 writes) | **8 ops** (1 cold wake read, 7 `transactionSync` writes) | **10.4× fewer storage ops** |
| **Pure framework overhead (`MODEL_MS=0`)** | **12.97 ms** (in-memory) / **827 ms** (2ms remote store) | **5.51 ms** (in-memory) / **~16 ms** (2ms store) | **2.4× in-mem / >10× remote** |
| **Turn 1 TTFT (flow entry, `MODEL_MS=25`)** | **58.69 ms** (2 cold calls: `classify` → `silent`) | **28.41 ms** (1 streaming call) | **2.1× faster TTFT** |
| **Turn 2 TTFT (mid-flow aside, `MODEL_MS=25`)** | **85.94 ms** (3 calls + canned English ask) | **56.23 ms** (2 calls, fluent natural reply) | **1.5× faster TTFT** |
| **Total LLM calls (with specialist handoff)** | **11 calls** | **10 calls** (9 calls if single agent) | **−1 to −2 calls, zero cold classifiers** |
| **Prompt-cache prefix stability** | Broken on `classify` (0%) & `collect` (`toolScope: 'closed'`) | **100% byte-identical `[tools, stableSystem[0]]`** | **90%+ KV cache hit potential** |
| **NLP regexes & wordlists** | 7 modules (`confirmParse`, `slotResolution`, `choiceMatch`, `collectDigression`, `hasQuestionMark`, `SentenceAggregator`, `safetyScanner`) | **0** | **100% multilingual** |

All 4 behavioral spike tests pass (`25 expect() calls`):
1. **Tool-boundary enforcement & Turn-Boundary Confirmation Latch:** Premature commits blocked, invalid Zod fields rejected inline, same-turn self-confirmation deterministically blocked, Sinhala/Singlish confirmation succeeds with zero wordlists.
2. **Multilingual correction / negation resets latch:** Tamil edit (`"வெள்ளிக்கිழமை வேண்டாம், சனிக்கිழமை போடுங்க"`) updates state and deterministically resets confirmation latch so stale commit is blocked.
3. **Punctuation-free mixed intent (`"friday and do you have oat milk"`):** Slot update + aside lookup execute in parallel in 1 step, 100% byte-identical tool prefix.
4. **Cloudflare DO eviction crash-window:** Eviction after `non_idempotent_write` dispatch stashes checkpoint, `recoverInterruptedEffects()` marks effect `unknown`, subsequent turn throws `UncertainEffectError` — never double-charges.

---

## 2. Finalized Design Decisions (Locked by Spike Findings)

### Decision 1 — Guarded Procedures (`defineProcedure`) Replace Imperative Flow Graphs
Instead of imperative `reply` / `collect` / `decide` / `runFlow` node graphs, transactional workflows are declared as **Guarded Procedures**:

```ts
export interface ProcedureDefinition<TState extends Record<string, unknown>> {
  id: string;
  description: string;
  stateSchema: z.ZodObject<z.ZodRawShape>;
  required?: readonly string[];
  /** Concise SOP instructions projected into volatile tail ONLY while active. */
  instructions: string;
  actions: Record<string, GuardedAction<TState>>;
}

export interface GuardedAction<TState extends Record<string, unknown>> {
  description: string;
  input?: z.ZodObject<z.ZodRawShape>;
  /** Pure deterministic precondition checked at tool boundary before execute(). */
  canRun?: (state: Partial<TState>) => true | string;
  /** Enforces turn-boundary confirmation latch (see Decision 3). */
  requiresConfirmation?: boolean;
  /** Explicit durability class (Blueprint §7). */
  effect: 'read' | 'idempotent_write' | 'non_idempotent_write';
  needsApproval?: boolean;
  completesProcedure?: boolean;
  execute: (ctx: { state: TState; input: Record<string, unknown>; toolCtx: ToolContext }) => Promise<unknown>;
}
```

### Decision 2 — Named Top-Level Guarded Action Tools + Atomic Final Field Patching
*Spike Finding:* Separate `update` + `submit` forced an extra LLM round-trip on the final slot turn (Turn 4 took 3 calls instead of 2).
*Finalized Design:*
- Each procedure exposes:
  - `<procId>__update` — accepts nullable partial `stateSchema` fields; validates each via Zod; returns `{ ok, state, missing, rejectedFields }`.
  - `<procId>__<actionName>` — named top-level tool whose schema merges `action.input` + optional partial `stateSchema` fields so the model can supply the final field and commit in **one** tool step when `requiresConfirmation` is false.
- Within a single model response containing multiple tool calls, the harness executes `*__update` tools **first** (in order) and remaining independent tools **in parallel**, so an in-step `[order__update, order__submit]` or `[order__update, check_menu]` batch works seamlessly.
- **Prompt-Cache Prefix Invariance:** All tool declarations are sorted and frozen at `compileHarness(agent)` time. Tool definitions NEVER mutate or drop between turns. Preconditions are enforced inside execution, keeping `[tools, stableSystem[0]]` 100% byte-identical.

### Decision 3 — Turn-Boundary Confirmation Latch (Zero Wordlists, Zero Bypass)
*Spike Finding:* Replaces `confirmParse.ts` completely without opening an adversarial self-confirmation loophole.
- Every procedure runtime record tracks `{ stateHash, lastModifiedTurn, summaryShownForHash }`.
- Whenever validated fields change (`nextHash !== existing.stateHash`), `lastModifiedTurn = currentTurn` and `summaryShownForHash = undefined`.
- At turn close, if the assistant emitted user-facing text, `summaryShownForHash = stateHash`.
- Any action with `requiresConfirmation: true` is **deterministically blocked** unless:
  ```ts
  rt.summaryShownForHash === rt.stateHash && currentTurn > rt.lastModifiedTurn
  ```
- **Properties:**
  - Impossible for the LLM to fill fields and self-confirm on the same turn.
  - Editing any field (in any language) automatically resets the latch and requires re-confirmation.
  - Confirmation works in **every human language, script, and phrasing** with **zero regexes and zero wordlists**.

### Decision 4 — Delete ALL NLP Regexes & Fixed Wordlists
Delete:
- `packages/core/src/flow/confirmParse.ts`
- `packages/core/src/flow/slotResolution.ts`
- `packages/core/src/flow/choiceMatch.ts` (keep structured UI button clicks via exact `selection.id` in `openRun`, delete free-text keyword matching & standalone `decide` calls)
- `packages/core/src/flow/collectDigression.ts` (`looksLikeOffScriptQuestion` WH-word regex)
- `packages/core/src/flow/collectUntilComplete.ts` (`hasQuestionMark` gating, silent extraction, English `renderCollectAsk`)
- `packages/core/src/runtime/channels/extractionTurn.ts`
- `packages/core/src/runtime/select.ts` & `hostControlGuard.ts` (cold-cache pre-classifiers)
- `packages/core/src/runtime/channels/streaming/SentenceAggregator.ts` (English abbreviations + ASCII `[A-Z]` lookahead; replace with `Intl.Segmenter(undefined, { granularity: 'sentence' })` only when sentence-gated output processors are configured)
- `packages/core/src/flow/` (3,047L) & `packages/core/src/flows/` (5,655L — move dynamic JSON authoring studio out of core or retire; never ship `validated: false` runtime schemas)

Retain (non-NLP structural validators):
- `piiGuard.ts` (Luhn/IBAN), `scrubSecrets.ts`, `parseSkillFrontmatter.ts`, `assertSafeSkillResourcePath.ts`, `ownerKey.ts`, structured `selection.id` handling.

### Decision 5 — Cloudflare Durable Objects Fast-Path (`@kuralle-agents/cf-agent`)
*Verified against installed `@cloudflare/ai-chat@0.13.0` and `agents@0.37.1`:*
1. **Do NOT wrap `onChatMessage` in a second `runFiber`.** `@cloudflare/ai-chat@0.13.0` ALREADY runs every `onChatMessage` turn inside `runFiber` (`AIChatAgent.CHAT_FIBER_NAME = "__cf_internal_chat_turn"`).
2. **Use `this.stash(checkpoint)` + `onChatRecovery(ctx)` natively:**
   - Before every write effect dispatch (`idempotent_write` / `non_idempotent_write`), persist `status = 'dispatched'` in `ctx.storage.transactionSync` AND call `this.stash({ version: 1, turnId, turnCount, activeAgentId, activeProcedures, lastEffectId })`.
   - Override `onChatRecovery(ctx)` to run `recoverInterruptedEffects()` — marking any unfinalized `non_idempotent_write` as `unknown` (refusing blind double-charge) while letting `committed` effects replay cleanly.
3. **Warm DO instance & 1 synchronous SQLite domain:**
   - Compile the agent harness ONCE per DO wake (cached on the DO instance; invalidated only on thread pin / generation bump — stop calling `buildRuntime()` on every `onChatMessage`).
   - Hydrate `kuralle_state` + `kuralle_effects` ONCE on cold wake (**0 SQL reads on warm turns**), write through via `ctx.storage.transactionSync` (**1 transaction per turn + 1 per write effect**).
   - Delete `OrchestrationStore.ts`, `BridgeSessionStore.ts` full-Session cloning, `kuralle_http_interrupts`, and manual alarm `startRunSweeper()` on the chat path.
   - Expose `AIChatAgent.messageConcurrency` (`"merge"` / `"latest"` / `"queue"`) and `chatStreamStallTimeoutMs` cleanly for omnichannel rapid-message coalescing and hung-provider protection.
4. **100% `workerd`-native core:**
   - Replace `import { randomUUID } from 'node:crypto'` across `packages/core/src/` with `globalThis.crypto.randomUUID()`.
   - Update `isOpenAIResponsesModel()` in `packages/core/src/runtime/promptCache.ts` to match `gpt-\d+` (fixing `gpt-6-*` cache key omission).

---

## 3. Concrete Execution Sequence (Once Designs Approved)

### Wave 1 — Dead-Code & Bloat Deletion (Non-Breaking)
1. Delete dead zero-consumer directories: `prompts/`, `persona/`, `foundation/`, `extraction/`, `callbacks/`, `authoring/`.
2. Strip retired v1 `capabilities/` (`CapabilityHost`, `LivePromptAssembler`, `ExtractionCapability`, `AutoRetrieveCapability`, `GuardrailCapability`, `PassThrough`, `adapters/gemini.ts`, `adapters/ai-sdk.ts`), keeping only the lean `ValidationCapability`/`RefinementCapability` interfaces + `groundingValidator` used by `Runtime` and `deployment`.
3. Deduplicate `core/src/eval/` into `packages/eval/`.
4. Remove dead flags & deprecated aliases (`voiceMode`, `truncateAt`, `hostSelect`, `selectHostTarget`, `adaptHostSelect`, `applyAnthropicCacheControl`, `AnthropicCacheTtl`).
5. Clean `knip`-flagged unused deps & unresolved imports.
6. Gate: `bun run build && bun run test && bun run typecheck:all && bun run knip`.

### Wave 2 — Conversational Harness vNext + Cloudflare Fast-Path
1. Implement `defineProcedure`, `compileHarness`, `GuardedAction`, Turn-Boundary Confirmation Latch, and `AtomicHarnessStore` in `packages/core/src/harness/`.
2. Replace `node:crypto` imports with `globalThis.crypto.randomUUID()`; fix `promptCache.ts` for `gpt-6+`; replace `SentenceAggregator` English rules with `Intl.Segmenter`.
3. Wire `Runtime` / `ConversationLoop` to consume `CompiledAgentHarness` and remove all NLP regex/wordlist modules (`confirmParse`, `slotResolution`, `choiceMatch`, `collectDigression`, `collectUntilComplete`, `extractionTurn`, `select`, `hostControlGuard`, imperative `flow/` & JSON `flows/`).
4. Refactor `packages/cf-agent` onto warm compiled harness + DO `ctx.storage.transactionSync` (`kuralle_state` + `kuralle_effects`) + `AIChatAgent` `this.stash()` / `onChatRecovery()`.
5. Update affected packages (`deployment`, `hono-server`, `cli`, `client`, examples, docs) and run full verification:
   - `bun run build && bun run test && bun run typecheck:all`
   - Cloudflare workerd tests (`packages/cf-agent` vitest-pool-workers)
   - Café latency benchmark + multilingual & crash-recovery conformance suite.
