# Wave 1 Design — Dead-Code & Bloat Deletion (Zero Behavior Regressions)

> **Goal:** Strip zero-consumer v1 subsystems, retired Gemini-live/voice capabilities, duplicate `core/src/eval`, dead compatibility aliases, and unused dependencies — keeping every surviving public feature, build, typecheck, and test suite 100% green.
> **Principle:** Safe, verifiable subtraction before Wave 2's architectural upgrade.

---

## 1. Exact Deletion Inventory (Verified Against Workspace Consumers)

### 1.1 Zero-Consumer Subsystems in `packages/core/src/`

| Directory / File | Lines | Verified Callers Across Entire Monorepo | Action |
| --- | ---: | --- | --- |
| `packages/core/src/prompts/` (10 files: `AgentPrompt.ts`, `PromptBuilder.ts`, `PromptAssembly.ts`, `PromptRenderer.ts`, `brandVoice.ts`, `templates.ts`, `security.ts`, `registry.ts`, `types.ts`, `index.ts`) | 2,288 | **0 runtime callers.** Only referenced in `Instructions` type union in `agentConfig.ts`, `renderInstructions` (`value.render()`), `core/src/index.ts`, and 2 unit tests (`agent-prompt.test.ts`, `prompt-builder-persona.test.ts`). Note: `apps/examples/commerce-agents` uses its own plain `brandVoice: string` property, NOT `core/src/prompts`. | **DELETE** directory + its 2 dedicated tests; simplify `Instructions` to `string \| ((ctx: { state: Record<string, unknown> }) => string \| Promise<string>)`. |
| `packages/core/src/persona/` (5 files: `builtins.ts`, `compose.ts`, `experiment.ts`, `types.ts`, `index.ts`) | 222 | Only imported by `prompts/` (deleted above), `types/session.ts` (optional field), and `test/compose-persona.test.ts`. | **DELETE** directory + dedicated test + unused session type field. |
| `packages/core/src/foundation/` (3 files: `AgentStateController.ts`, `DefaultAgentStateController.ts`, `index.ts`) | 123 | Only imported by `session/SessionManager.ts` and `test/foundation/AgentStateController.test.js`. | **DELETE** directory + dedicated test; check `SessionManager.ts` usage in `packages/client` (if `client` only uses types, inline or remove). |
| `packages/core/src/extraction/` (`ExtractionStrategy.ts`) | 50 | Only imported by retired `capabilities/ExtractionCapability.ts`. | **DELETE**. |
| `packages/core/src/callbacks/` (`README.md`) | 0 (TS) | Empty directory with stale docs. | **DELETE**. |
| `packages/core/src/capabilities/` — retired Gemini-live / v1 voice pieces: `LivePromptAssembler.ts` (267L), `ExtractionCapability.ts` (124L), `AutoRetrieveCapability.ts` (59L), `GuardrailCapability.ts` (46L), `adapters/gemini.ts`, `adapters/ai-sdk.ts`, `CapabilityHost` in `capabilities/index.ts`, `refinement/PassThrough.ts`, `validation/PassThrough.ts` | ~960 | **0 runtime callers.** Only `ValidationCapability` (41L), `RefinementCapability` (23L), and `validators/groundingValidator.ts` are currently referenced by `Runtime`/`agentTurn`/`deployment/binder.ts`. | **DELETE** retired v1 capability host, Gemini adapter, and PassThrough classes; move the 2 tiny interfaces (`ValidationCapability`, `RefinementCapability`) + `groundingValidator` under `runtime/policies/` (or keep lean until Wave 2 consolidates middleware). |
| `packages/core/src/eval/` (4 files: `EvalRunner.ts`, `scoring.ts`, `simulation.ts`, `types.ts`) | 598 | Duplicates `packages/eval/` (550L). Check if `packages/eval` imports from `@kuralle-agents/core` — if `packages/eval` wraps `core/src/eval`, move the implementation into `packages/eval` so `core` has zero eval runner code. | **MOVE / DEDUPLICATE** out of `core` into `packages/eval`. |

### 1.2 Dead Flags, Deprecated Shims & Unused Fields in `packages/core/src/`

| Item | Location | Action |
| --- | --- | --- |
| `HarnessConfig.voiceMode` | `types/agentConfig.ts`, `runtime/Runtime.ts` | **DELETE** (declared, never read anywhere). |
| `TurnResult.truncateAt` | `types/channel.ts` | **DELETE** (declared, never read anywhere). |
| `hostSelect` / `selectHostTarget` / `adaptHostSelect` | `runtime/Runtime.ts`, `runtime/hostLoop.ts`, `runtime/hostClassifyAdapter.ts`, `runtime/select.ts` | **DELETE** deprecated `@deprecated` test-injection shims (update any remaining tests to pass `hostClassify` / `classify`). |
| `applyAnthropicCacheControl` | `runtime/promptCache.ts` | **DELETE** `@deprecated` alias (use `applyConversationCacheControl`). |
| `AnthropicCacheTtl` | `runtime/promptCache.ts` | **DELETE** `@deprecated` type. |
| `packages/core/src/authoring/` (3 files, 4 lines) | Re-export wrappers | **INLINE** directly into `index.ts` or keep single file, removing pointless indirection. |

### 1.3 `knip`-Flagged Unused Dependencies & Dead Files

From `bun run knip --reporter compact`:
- **Unused dependencies to remove** (verify each before removing):
  - `packages/cli/package.json`: `@kuralle-agents/hono-server`
  - `packages/cf-agent/package.json` (devDependencies): `@babel/plugin-proposal-decorators`
  - `packages/plugins/package.json` (devDependencies): `@kuralle-agents/fs`
  - Root `package.json`: `@ai-sdk/otel` (verify if used by `packages/core` via workspace resolution before touching!)
- **Unresolved import fix:** `packages/cli/test/memory-command.test.ts` referencing `../../../core/src/events/TurnHandle`.
- **Trim internal re-exports** flagged by `knip` across `packages/core/src/*/index.ts` and `packages/core/src/index.ts`.

---

## 2. Estimated Wave 1 Impact

- **~4,300–4,800 lines deleted** from `packages/core/src/` alone (plus dedicated dead tests & unused deps).
- **Zero breaking changes** to active conversational agent APIs (`defineAgent`, `defineTool`, `createRuntime`, `KuralleAgent`, `KuralleThreadAgent`).
- Clean baseline for Wave 2.

---

## 3. Verification Gate for Wave 1

```bash
bun run build
bun run test
bun run typecheck:all
bun run knip
```
Every gate must pass with exit code 0 before starting Wave 2.
