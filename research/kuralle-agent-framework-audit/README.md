# Kuralle conversational-agent framework audit

**Audit date:** 2026-09-16  
**Repository state:** `d5b948c5f3ab7eb79e4ac148da670c5c6bca221f`, plus the staged `collectUntilComplete` regression change  
**Release baseline:** `v0.25.0` at `dabc567fec8b44ddbbdd952a25aca59a3b5f2c37`

This is an engineering review of Kuralle as the orchestration core for production text and voice customer-facing agents. Cloudflare Agents remains the optimized reference runtime, while the deployment-portability extension covers customer-controlled Cloudflare, Vercel, AWS, Google Cloud/Cloud Run, and Docker deployments. It covers agent definition, routing, free conversation, deterministic flows, model/tool iteration, policies, streaming, cancellation, durable effects, recovery, memory, handoffs, evaluation, host semantics, and runtime adapters. It does not treat telephony, STT, TTS, or media transport as responsibilities of the core.

The implementation-ready design is in [BLUEPRINT.md](./BLUEPRINT.md). The cross-cloud host contract, platform profiles, code sketches, and conformance plan are in [DEPLOYMENT-PORTABILITY.md](./DEPLOYMENT-PORTABILITY.md). The primary-source comparison and research provenance are in [prior-art/sources.md](./prior-art/sources.md).

## Executive verdict

Kuralle already has a credible, well-tested text-agent kernel. Its strongest design choice is that the model loop is not the product: deterministic flows, policy gates, durable effect callsites, approvals, signals, replay, and handoffs surround a replaceable `ModelTurnLoop`. That is the right foundation for transactional customer experience agents and is more defensible than another thin ReAct wrapper.

It is not yet safe to present the current API as a production-complete voice core, as providing exactly-once external effects, or as multi-replica portable. Seven invariants remain release-critical:

1. a headless flow's opening input can still be classified as a digression and routed away;
2. assistant history records generated text, not the portion actually delivered to a voice user;
3. cancellation closes the event stream before a terminal outcome and does not reliably persist `aborted`;
4. the Cloudflare adapter duplicates durable-run ownership instead of using Agents SDK fibers as its lifecycle boundary;
5. the effect journal can re-execute an external side effect after a crash between execution and finalization;
6. persisted JSON-schema flows expose a validator whose runtime validation is intentionally a pass-through;
7. portable deployments lack one fenced, atomic command boundary across inbox dedupe, snapshot/run state, effect journal, durable events, and queued follow-up work.

The recommendation is **evolve, do not replace**. Preserve the flow engine, event vocabulary, durable journal, policy model, and model-loop SPI. Put them behind a smaller compiled-agent and conversation-kernel contract; make input provenance, output delivery, cancellation, and effect uncertainty explicit. Cloudflare then owns its actor/fiber lifecycle, while a Postgres reference host supplies fenced coordination, atomic inbox/snapshot/journal/event/outbox commits, cursor replay, and workers for Vercel, AWS, GCP, and Docker.

### Readiness scorecard

| Dimension | Current assessment | Target gate |
| --- | --- | --- |
| Text conversation loop | Strong beta | Ship after input-provenance and cancellation fixes |
| Deterministic workflows | Strong design, one P1 routing defect | Explicit input origin; runtime schema validation |
| Tool/effect durability | Strong internal journal, qualified external guarantee | Effect classes plus required downstream idempotency |
| Streaming | Good transport hygiene | Bounded event fan-out and explicit terminal events |
| Voice orchestration | Contract exists but is incomplete | Delivered-output commit and interruption conformance suite |
| Cloudflare runtime | Correct base class, duplicated recovery authority | `AIChatAgent` transcript authority plus fibers |
| Cross-host deployment | Good transport/store pieces, incomplete failure semantics | Certified Cloudflare and portable-Postgres host profiles |
| Safety/policy | Capable but latency-oblivious defaults | Compiled policy lanes and channel budgets |
| Evaluation | Excellent unit coverage, weak behavioral corpus | Multi-turn, transaction, recovery, and voice eval gates |
| API architecture | Feature-rich, too implicit | Compile to immutable, discriminated runtime IR |

## Scope and method

The review combined code-path tracing, black-box reproduction, full test execution, release-delta review, API-size measurements, and current primary-source research. The main runtime paths inspected were:

- `defineAgent` and agent-shape derivation;
- `Runtime`, `openRun`, `hostLoop`, `runFlow`, and `collectUntilComplete`;
- `TextDriver`, `ModelTurnLoop`, `AiSdkModelTurnLoop`, and model tool dispatch;
- `RunContext`, `RunStore`, leases, effect journaling, approvals, signals, and sweepers;
- streaming gates, event transport, handoffs, memory, compaction, and tracing;
- `@kuralle-agents/cf-agent`, `BridgeSessionStore`, and SQLite stores;
- stored flow definition rehydration and JSON Schema adaptation;
- eval fixtures and root verification scripts.

The review intentionally compares architectural boundaries rather than feature-list parity. Sierra is useful for production CX invariants, Mastra and LangGraph for workflow/persistence ergonomics, OpenAI Agents SDK and AI SDK for loop controls, Cloudflare for runtime ownership, and Dograh/LiveKit for voice product and turn-delivery behavior.

## What is already excellent

### 1. Determinism surrounds, rather than competes with, the LLM

Kuralle gives customer-facing transactions an explicit flow machine while retaining free conversation and handoff. Flow digest pinning, node-scoped tools, typed transitions, approvals, signals, and durable callsites provide structure that a generic tool loop does not. This aligns with Sierra's public position that production transactions need deterministic API sequencing and the ability to bypass model judgment for hard requirements.

### 2. `ModelTurnLoop` is the right seam

`TextDriver` owns context composition, policies, stream gating, and turn semantics; `AiSdkModelTurnLoop` owns provider/tool iteration. The separation means Kuralle can use AI SDK's multi-step loop where appropriate without surrendering Kuralle's journal and control semantics. Keep this boundary and make it narrower; do not collapse orchestration into provider callbacks.

### 3. The durable journal handles difficult concurrency details

The implementation reserves deterministic callsites, preserves source-order results for explicitly parallel-safe tools, caps concurrency, waits for siblings before suspension, and replays finalized results. These are real harness capabilities, not wrapper code. Approval and signal resumption also share the same durable vocabulary.

### 4. Streaming has been tested against deployment reality

The stream adapter sets `no-transform`, disables content encoding, and sends `X-Accel-Buffering: no`, with an unusually useful explanation of proxy buffering failure. Typed stream parts and the AI SDK UI bridge are a solid public boundary.

### 5. Test investment is substantial

Core source and test code are almost one-to-one by lines: 39,669 source lines and 39,337 test lines across 321 source and 231 test TypeScript files. The complete core suite passes. The weakness is not unit discipline; it is the absence of enough cross-turn, crash-window, and voice-delivery specifications.

## Severity model

- **P1 — release blocker:** can misroute a transaction, produce false durable/safety claims, corrupt conversation truth, or prevent reliable recovery.
- **P2 — required for the target architecture:** material reliability, latency, operability, or maintainability risk that can be temporarily bounded.
- **P3 — simplification:** meaningful design debt, but not a correctness blocker by itself.

## P1 findings

### P1-1. A headless flow opener can be routed away as a digression

**Evidence.** The staged change correctly stops a conversation transport's flow-entering message from being treated as an aside: that message lives in `messages`, so `consumedPendingInput` is false. The comment accurately notes that this does not cover `runtime.run({ kind: 'flow', flowName, input })`. `openRun` preassigns `activeFlow`, then places the same opening input into pending input. `collectUntilComplete` therefore sees `consumedPendingInput === true`; if extraction makes no progress, out-of-band control can exclude the active flow and transfer to another agent.

The added black-box reproduction in `runs/repro-flow-opener-digression.test.ts` passes by observing the bad current behavior: the flow opener transfers to billing instead of remaining at the collect node. The staged regression test covers only the conversation entry path.

**Impact.** An API-started transaction can leave the requested flow on its first input. This is a data-plane correctness issue, not a routing-tuning issue.

**Root cause.** Input semantics are inferred from storage location and a mutable `turnInputConsumed` boolean. That cannot distinguish `flow_start`, `flow_resume`, a fresh conversation turn, or a true in-flow aside.

**Required change.** Carry an immutable `InputEnvelope.origin` and `flowRelation` from `openRun` through the flow engine. Digression is permitted only for input explicitly related as `in_flow_turn`; it must never be inferred from pending state. Add the discriminating test before changing the condition. See Blueprint §4.

### P1-2. Voice interruption does not preserve conversation truth

**Evidence.** Core types expose `outputCapability`, `TurnResult.interrupted`, `truncateAt`, and `RunContext.bargeIn`, but the contract is disconnected:

- `HarnessConfig.voiceMode` is declared but not consumed by the runtime;
- `truncateAt` is declared but never read;
- core does not supply a dedicated `bargeIn` signal when it creates the run context;
- flow execution notices `turn.interrupted`, but appends `turn.text` first;
- free-conversation `hostLoop` does not branch on `interrupted` and persists the complete generated text.

This stores words the user may never have heard. The next model turn then reasons from a fictional transcript. A voice wrapper cannot repair that after the core has already committed the assistant message.

**Impact.** Follow-up turns can appear incoherent, transaction disclosures can be recorded as delivered when they were not, and barge-in cannot be audited accurately. The issue applies to TTS pipelines and native realtime adapters, even if media transport remains external.

**Required change.** Separate generated output from delivered output. The media adapter must acknowledge a monotonically increasing delivered boundary; interruption commits only the acknowledged prefix. LiveKit implements the same user-visible invariant by truncating history to the portion heard before interruption. See Blueprint §5.

### P1-3. Cancellation lacks a single durable terminal outcome

**Evidence.** `TurnHandle.cancel()` aborts the controller and immediately closes the event bus. The run finalizer may later emit `done`, but live stream consumers have already been released. `RunState` includes `aborted`, yet normal source paths do not assign that status; aborted or thrown runs can remain `running` with their lease cleared. Generic errors can also emit terminal cleanup while the promise rejects, so event and promise consumers can observe different endings.

**Impact.** Clients cannot reliably distinguish cancellation, interruption, error, and successful completion. Operators can see orphan-looking `running` states after intentional cancellation. Voice adapters especially need a prompt, ordered terminal signal.

**Required change.** `cancel()` should request cancellation only. The run owner must atomically transition to exactly one terminal state and then emit exactly one terminal event before closing the live stream. Define a terminal-result algebra shared by promise, event, run state, and fiber status. See Blueprint §6.

### P1-4. Cloudflare and Kuralle both act as the durability authority

**Evidence.** `KuralleAgent` correctly extends `AIChatAgent`, and `BridgeSessionStore` correctly treats Cloudflare's messages as the chat transcript. Kuralle nevertheless maintains a separate run store, orchestration SQLite tables, event log, extracted-value store, leases, and an opt-in alarm sweeper. The adapter does not integrate current Agents SDK `runFiber`, `startFiber`, `stash`, or `onFiberRecovered` primitives.

Cloudflare now documents `AIChatAgent` as already owning message persistence and resumable streaming, while fibers persist progress in the Durable Object's SQLite storage and provide activation-time plus alarm recovery. Kuralle's sweeper can recover its own journal, but there are two lifecycle authorities and a crash boundary between Kuralle committing assistant output and `AIChatAgent` consuming/persisting it.

**Impact.** Recovery behavior depends on adapter setup, state can be committed in one domain but not the other, and the platform cannot inspect/cancel the Kuralle execution as one native operation. This is an architectural risk demonstrated by the two commit paths, not a claim of a known production incident.

**Required change.** On Cloudflare, make `AIChatAgent` the transcript/stream authority and a named fiber the turn lifecycle authority. Keep Kuralle's effect ledger only for domain effects that fibers do not semantically replace. Store the minimal kernel checkpoint in `stash`; recover through `onFiberRecovered`. See Blueprint §9.

### P1-5. “Exactly once” is stronger than the external-effect guarantee

**Evidence.** `replayOrExecute` persists a `running` intent, calls the external tool, then finalizes the journal entry. If the process dies after the external system commits but before `finalizeStep`, recovery sees `running` and executes the tool again. The HTTP helper forwards a generated `Idempotency-Key`, which is good, but arbitrary `defineTool` implementations are not forced to honor it. Public comments describe wrapped tools as “exactly-once on replay.”

**Impact.** Payments, refunds, bookings, tickets, emails, and CRM changes can duplicate under the precise crash condition durability is meant to handle.

**Required change.** State the guarantee as replay-safe execution backed by a journal. Classify effects as `read`, `idempotent_write`, or `non_idempotent_write`; require an externally enforced idempotency key or an explicit compensation/reconciliation strategy for writes. Persist `unknown` when execution may have happened but confirmation did not. Never silently retry `unknown` non-idempotent effects. See Blueprint §7.

### P1-6. Stored JSON Schema is model-facing, not runtime-validating

**Evidence.** `adaptJsonSchema` advertises `validated: false` and its Standard Schema `validate` method always returns `{ value }`. Stored flow definitions use this adapter for node schemas. The model sees the JSON Schema, but Kuralle's deterministic boundary does not enforce it at runtime.

**Impact.** A remotely authored transaction flow can accept structurally invalid model or tool output while appearing schema-backed. This undermines the principal reason to choose flows over unconstrained agent behavior.

**Required change.** Compile stored schemas with a real validator such as Ajv, or require a host-supplied `JsonSchemaValidator`. Fail flow activation if no validator supports the schema dialect/features. Keep `warn` only for authoring diagnostics, never for an executable production definition. See Blueprint §8.

### P1-7. Portable hosting has exclusion but not a fenced atomic command boundary

**Evidence.** The repository already has a portable Hono deployment router, optimistic Postgres stores, immutable deployment artifacts, event cursors, and a renewable `PostgresThreadExecutionCoordinator`. However:

- core session/run serialization still relies on process-local mutexes;
- the Postgres coordinator returns no monotonically increasing fencing token, so a stale owner cannot be rejected uniformly after lease takeover;
- session state, run state/steps, audit, durable stream events, and scheduled work are separate commits;
- `Runtime.emit` appends to the configured event log in the background and suppresses rejection;
- `createSweepJobRunner` explicitly requires exactly one sweeper per `RunStore` because its recovery mutex is process-local.

Optimistic version checks protect individual records but do not make the accepted command, new snapshot, journal mutations, client-visible events, and queued continuation one durable fact.

**Impact.** Ordinary autoscaling on Vercel, Lambda, Cloud Run, ECS, or multi-container Docker can produce duplicate model/effect work, stale-owner writes, lost terminal events, or partially published continuations. The current pieces are suitable foundations, but their composition is not yet a certified multi-replica runtime.

**Required change.** Add a host-semantic contract with renewable leases plus fencing, transactional inbox/outbox, one atomic conversation commit, serializable continuation checkpoints, cursor-based reconnect, capability preflight, and a cross-adapter fault-injection suite. Keep Cloudflare as an optimized actor adapter and use PostgreSQL as the portable reference lifecycle. See [the deployment-portability design](./DEPLOYMENT-PORTABILITY.md).

## P2 findings

### P2-1. Agent behavior is inferred from a wide, weakly validated configuration

`AgentConfig` combines model selection, routing, flows, tools, handoffs, knowledge, memory, guardrails, policy, validation/refinement, limits, skills, and workspace concerns. `HarnessConfig` adds stores, models, transcription, compaction, scheduling, tracing, filters, goals, gates, and durability. `defineAgent` performs limited validation, while runtime behavior is inferred from which fields happen to be populated and by precedence rules in `deriveAgentShape`.

The current core has 1,715 source-level `export` declarations; `Runtime.ts` is 1,649 lines, `runFlow.ts` 860, and the main index 768. Size alone is not a defect, but the public configuration does not compile into a small set of explicit modes before execution.

**Required change.** Introduce `compileAgent(definition) -> CompiledAgent | Diagnostic[]`. The result has a discriminated mode, resolved capabilities, compiled policy plan, compiled flows, immutable release hash, and no authoring conveniences. Runtime code consumes only this IR. This creates one validation choke point and makes immutable releases/eval pinning possible.

### P2-2. Policy defaults can erase streaming and multiply model latency

An unspecified processor/validator stream granularity defaults to `turn`, which buffers the whole response. Sentence granularity awaits each gate serially; an LLM-based gate can therefore add one model round trip per sentence. This is safe-looking configuration with severe and non-obvious time-to-first-audio and cadence costs.

**Required change.** Compile policy lanes by semantic need:

- deterministic input/tool authorization before execution;
- deterministic incremental output filters on the streaming path;
- one bounded model supervisor before release only where risk requires it;
- advisory/postflight evaluators off the user latency path.

Every compiled plan should expose whether it buffers, its timeout/failure policy, and a channel-specific latency budget. Voice mode should reject a per-sentence model gate unless explicitly overridden.

### P2-3. The live event bus retains every event per turn

`createEventBus` stores every `StreamPart` in an array, and each iterator starts at index zero. This gives convenient replay to late readers but makes memory proportional to all deltas, tool payloads, and the number/duration of turns. Cloudflare already supplies persistent messages and resumable streams; Kuralle also has a durable event log.

**Required change.** Split bounded live multicast from durable replay. Live readers get a small ring buffer and backpressure/overflow policy; late or reconnecting readers ask the host event store from a cursor. Do not keep an unbounded second copy in the handle.

### P2-4. Behavioral evaluation is far behind unit coverage

The eval package provides transcript replay and scorer registration, but the repository has only a very small golden corpus and no strong evidence that multi-turn behavioral gates run in CI. There is no voice benchmark covering endpointing, false interruption, unheard-output truncation, tool latency, or recovery mid-turn.

**Required change.** Treat every annotated failure as a replayable conversation case, pin it to an immutable compiled-agent release, and run deterministic mock APIs. Add task success, policy, tool sequence, latency, recovery, and heard-transcript scorers. Sierra's release snapshots and conversation-test feedback loop are the right product benchmark; its current voice work also demonstrates that audio conditions and free-form turn-taking need their own grounded suite.

### P2-5. Mutable, duplicated state obscures ownership

Conversation runs copy messages between session and run state; handoffs mutate the active agent in a shared `RunContext`; Cloudflare then reconstructs a session from its own message table plus orchestration state. These choices work locally but make it hard to state which record is canonical at every crash point.

**Required change.** Use immutable `TurnSnapshot` input and a single `KernelCommit` output. The host owns transcript and lifecycle; the kernel owns only orchestration checkpoint and domain-effect ledger. A handoff returns a transition—it does not mutate the running context in place.

## P3 findings

### P3-1. Optional product features sit too close to the kernel

Knowledge retrieval, extracted memory, skills, workspace, dynamic authoring, compaction, goal tracking, and scheduling are useful, but most should be optional services or packages. A small kernel should be usable without importing or configuring them.

### P3-2. End-of-turn work blurs response completion

Compaction, run closure, and goal tracking are awaited in the runtime finalization path. They do not block first token, but they can delay `done`, connection closure, and caller-visible completion. Separate “assistant output committed” from “post-turn maintenance complete,” and make non-critical maintenance recoverable background work.

## Review of the latest staged change

The staged `collectUntilComplete` change is directionally correct and its new conversation regression test should remain. It removes a brittle binding-flow exception and prevents the message that entered a flow from immediately being treated as a digression on the conversation transport.

It should not ship as the final fix because the source comment itself documents an exposed counterexample. The boolean `consumedPendingInput` is being asked to represent provenance it does not contain. The minimal release-safe sequence is:

1. add the failing `kind: 'flow'` opener case to the core suite;
2. add an explicit origin/relation field at `openRun`;
3. permit digression only for a later in-flow conversation input;
4. cover conversation-enter, headless-flow-start, resumed-flow-answer, correction, and true aside cases;
5. remove the explanatory known-bug comment after all cases pass.

The post-`v0.25.0` committed change is primarily the commerce example, not a core runtime rewrite. The release itself focused on packaging/CLI/runtime compatibility and does not change this architectural assessment.

## Comparative assessment

| Reference | What it demonstrates | Kuralle implication |
| --- | --- | --- |
| Sierra | Deterministic API interactions, composable skills, layered supervisors/guards, immutable releases, conversation-derived tests | Kuralle's flows and policies are strategically correct; add compiled immutable releases and behavioral evals |
| Mastra | Broad TypeScript platform with agents, workflows, networks, suspend/resume snapshots, studio and observability | Do not chase breadth in core; match explicit workflow snapshots and developer diagnostics |
| OpenAI Agents SDK | Compact runner contract, streams, abort signals, sessions, handoffs, tool concurrency, guardrail execution modes | Make Kuralle's turn contract equally legible while retaining its stronger domain-flow/effect semantics |
| AI SDK | Provider-portable streaming and built-in multi-step tool loops with `stopWhen` | Keep the custom loop only where journal/control semantics add value; delegate basic provider mechanics |
| LangGraph | Checkpointed graph state, threads, interrupts, replay/fork, persisted successful sibling writes | Make checkpoint and resume boundaries explicit; document re-execution semantics just as precisely |
| Cloudflare Agents | Runtime/platform layer: DO lifecycle, SQLite, connections, resumable chat, schedules, fibers and recovery | Kuralle should be framework/harness, not a second platform lifecycle manager |
| Dograh | Complete self-hosted voice product: visual flows, providers, telephony, audio/chat testing, campaigns/UI | Product benchmark, not a kernel template; integrate through adapters and avoid absorbing platform breadth |
| LiveKit Agents | Voice turn detection, barge-in, false-interruption handling, history truncation to heard speech | Defines the minimum delivery/interruption contract Kuralle must expose |

### Positioning

Kuralle should be described as a **deterministic conversational-agent framework and harness**:

- richer transaction semantics than a generic tool runner;
- smaller and more embeddable than Mastra or Dograh;
- runtime-portable, with a first-class Cloudflare host;
- media-provider-neutral, with a strict voice delivery contract;
- explicit about delivery, cancellation, replay, and effect uncertainty.

It should not claim to be a telephony platform, a model SDK, a generic workflow engine, or an exactly-once transaction processor.

## Target architecture

```text
Dograh / LiveKit / web / custom channel adapters
        │  input envelopes, delivery acks, interruption
        ▼
Kuralle host semantic contract
  fenced ownership │ atomic commit │ continuation │ event cursor
        │
        ├── optimized Cloudflare host: AIChatAgent + DO SQLite + fibers
        └── portable host: Hono + PostgreSQL + workers
              └── Vercel │ AWS Lambda/ECS │ Cloud Run │ Docker
        │  immutable snapshot, recorded effects, terminal outcome
        ▼
Kuralle conversation kernel
  compiled agent │ turn reducer │ flow machine │ policy plan │ effect broker
        │
        ├── ModelTurnLoop (AI SDK/provider implementation)
        ├── domain tool executors
        ├── memory/knowledge services
        └── trace/eval sinks
```

The ownership rule is:

- **channel owns perception and delivery**: endpointing, STT, TTS, playback, and delivered offsets;
- **the selected host owns runtime lifecycle**: connection projection, fenced turn ownership, atomic persistence, recovery, schedules, and continuation status;
- **Cloudflare's adapter specializes that ownership** with `AIChatAgent`, Durable Objects, SQLite, and fibers;
- **Kuralle owns conversational decisions**: agent/flow state, policy decisions, tool intents, domain-effect ledger, and deterministic commit;
- **external systems own business facts**: Kuralle references them and uses externally enforced idempotency for writes.

## Keep, change, and remove

### Keep

- `ModelTurnLoop` as an SPI;
- deterministic flows and control events;
- effect callsite derivation and ordered parallel dispatch;
- approvals, signals, and durable transition vocabulary;
- typed stream parts and trace hooks;
- the `AIChatAgent` subclassing strategy;
- no-buffering response headers and streaming tests.

### Change

- authoring config to compiled immutable IR;
- pending-input inference to explicit provenance;
- generated text persistence to delivery-acknowledged output commit;
- cancellation to one terminal state machine;
- “exactly once” to classified, qualified effect semantics;
- stored schema pass-through to real validation;
- unbounded event replay to bounded live fan-out plus durable cursor replay;
- Cloudflare sweeper-first recovery to native fibers;
- independent portable stores to one fenced atomic conversation commit;
- a single-process sweeper assumption to per-run fenced recovery claims;
- provider-specific deployment assumptions to capability-checked host profiles.

### Remove or deprecate

- unused `HarnessConfig.voiceMode`;
- `truncateAt` unless replaced by the delivery-ack protocol;
- in-place handoff mutation in the kernel;
- claims that generic wrapped tools execute exactly once;
- production execution of `validated: false` flow schemas;
- duplicated transcript ownership in runtime adapters.

## Release and migration gates

### Gate A — correctness hotfix

- all five input-provenance cases pass;
- cancellation persists `aborted` and emits one terminal event;
- public exactly-once wording is corrected;
- executable stored flows reject unvalidated schemas.

### Gate B — kernel boundary

- runtime consumes `CompiledAgent`, not raw authoring config;
- one `TurnSnapshot -> KernelCommit` contract drives conversation and flow runs;
- handoff is a returned transition;
- live event memory is bounded.

### Gate C — Cloudflare-native durability

- every turn has a fiber ID/idempotency key;
- checkpoint recovery is tested across Durable Object eviction;
- `AIChatAgent.messages` is the only chat transcript authority;
- one cancellation action converges fiber, Kuralle run, event stream, and client result.

### Gate C2 — portable multi-replica host

- PostgreSQL commits inbox dedupe, snapshot, journal mutations, durable events, and outbox rows atomically;
- every owner and recovery worker carries a fencing token and stale commits are rejected;
- multiple sweepers/workers can race safely without a singleton process;
- Hono transport reconnects through durable cursors and does not own turn lifetime;
- the same compiled release passes conformance on Vercel, AWS, Cloud Run, and Docker text profiles.

### Gate D — voice conformance

- history contains only delivered assistant output after interruption;
- false interruptions can resume without duplicate transcript;
- barge-in cancels model/tool/TTS work cooperatively;
- time-to-first-audio and sentence cadence meet explicit budgets;
- voice tests cover noise, partial STT, long tools, recovery, and native realtime.

### Gate E — behavioral release discipline

- compiled release hash pins prompts, flows, model policy, tool schemas, and knowledge version;
- multi-turn golden/eval suite is mandatory in CI;
- production traces can be promoted to redacted replay cases;
- release comparison reports task success, safety, latency, and cost regressions.

## Verification record

Executed against the audited worktree:

```text
bun test packages/core/test/core-flow/digression.test.ts
  9 pass, 0 fail

bun test runs/repro-flow-opener-digression.test.ts
  1 pass, 0 fail (asserts the currently incorrect transfer)

bun run --cwd packages/core test
  Bun:    1,464 pass, 0 fail, 4,465 expect() calls, 231 files
  Loop:   6 pass, 0 fail
  Vitest: 3 files, 6 tests pass
```

The full suite being green increases confidence in existing behavior but does not negate the black-box counterexample; it shows the missing case is outside the current core suite.

## Final decision

Proceed with Kuralle as the framework/harness layer for a self-hostable Dograh alternative, with Cloudflare as the optimized reference host and PostgreSQL/Hono as the portable reference host, subject to Gates A–D and C2. Do not rewrite it around another generic agent loop or around a provider workflow DSL. The distinctive value is already present in deterministic transactions and durable control; the next engineering cycle should make those guarantees smaller, explicit, and true across text, voice, crash recovery, external effects, and multi-replica deployment.
