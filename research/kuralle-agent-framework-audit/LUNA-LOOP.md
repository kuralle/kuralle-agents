# A faster Kuralle conversation loop

[December 19 implementation, multilingual evaluation and complete trace table](./CONVERSATION-LOOP.md)

18 December 2026 · [Case medians](./paths/luna-summary.csv) · [Five-turn sessions](./paths/luna-sessions.csv) · [Runnable café](./paths/luna-cafe.mjs)

**Keep AI SDK 7 for provider calls. Give Kuralle one owner for every decision to continue, speak, pause or commit a tool effect.** Keep the existing Cloudflare chat adapter for interactive deployments. A smaller Durable Object host can use the same core when chat transport is unnecessary. Keep ordinary Node workers first-class. There is no measured reason to change provider libraries for latency.

## What moved the numbers

I used [GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna) via Responses with reasoning effort set to `none` and storage disabled. The [recorder](./paths/recorder.mjs) checks all three in the outgoing request. The menu and invoice are local fixtures. Each café sample starts with an empty session. Times sum the five turns from invocation to completion, excluding user think time. Each row is the median of three sessions.

| Code and dependencies | Day resolution | Calls | Time | Passed |
| --- | --- | ---: | ---: | ---: |
| npm 0.25.0 | model | 15 | 11.46 s | 3/3 |
| npm 0.26.0 | model | 12 | 10.32 s | 3/3 |
| patched core on 7.0.74 | model | 10 | 8.42 s | 3/3 |
| patched core on 7.1.14 | model | 10 | 8.29 s | 3/3 |
| npm 0.25.0 | local, literal fields | 14 | 10.71 s | 3/3 |
| npm 0.26.0 | local, literal fields | 11 | 8.33 s | 3/3 |
| patched core on 7.0.74 | local, literal fields | 9 | 8.21 s | 3/3 |
| patched core on 7.1.14 | local, literal fields | 9 | 7.18 s | 3/3 |

CSV labels `candidate` and `next` mean patched 7.0.74 and 7.1.14 respectively. The ninth configuration tested the local day resolver alone on 0.26.0 and passed 3/3. All 27 scored sessions passed. A separate Node 22.22.2 run on 7.1.14 took 6.82 s with nine requests. The standalone npm install of the local core tarball also produced the right draft and $18.50 invoice.

The paired published versions used AI SDK 7.0.74 and OpenAI provider 4.0.24. The new stack used 7.1.14 and 4.0.140. Published-version pairs alternated order. Patched runs happened later. Provider variance, network conditions and dependency changes all affect these small samples. **The repeatable saving is two requests.** The timing difference between SDK minors cannot be attributed to the library. No evidence here supports a 10× conversation speedup.

The broader matrix passed 54/54 on each published version and 54/54 on the new stack. It covers 18 cases, including deterministic paths. Those 54 new runs sent 66 requests. Median plain chat took 600 ms, a tool lookup 1,355 ms and a supervisor turn 1,902 ms. Local collection took 1.34 ms versus 601 ms with the model. The local path is useful only where it can prove the value.

| Grounded café on 7.1.14 | Calls | First visible text | Completion |
| --- | ---: | ---: | ---: |
| Start pickup | 2 | 1,871 ms | 1,871 ms |
| Ask about the special | 3 | 1,748 ms | 1,802 ms |
| Give the item | 1 | 612 ms | 612 ms |
| Give the weekday | 0 | 0.99 ms | 1.34 ms |
| Ask about the invoice | 3 | 2,054 ms | 2,268 ms |

The menu and invoice turns account for six of nine requests. A high-value experiment would route an explicit menu button directly to the authorized lookup, render the returned amount, then resume the parked question. Keep open-ended text on the existing path for comparison. A billing shortcut must still authorize the account and verify the handoff. Measure whether either shortcut preserves answers and removes a request on real traffic.

## Why extraction failed

Luna passed even on the unpatched release. The [regression replay](../../packages/core/test/core-channel/extraction-early-break.test.ts) supplied a plausible but false submission while the customer asked about the special. Before the fix the flow completed with `todays_special` and `friday`. The schema established that the strings were allowed. It could not establish that the user chose them.

* A mid-flow question eligible for out-of-band handling defaults to checking the model's values against the current message. The preview that stops generation and the merge that saves state use the same policy. Explicit `verbatimFields` selects the exact literal fields on every turn, allowing normalized dates, summaries and other transformations elsewhere.
* A media-only reply cannot borrow evidence from an older turn. A literal weekday cannot come from a prefix. Rejected-only submissions are visible in extraction telemetry.
* A valid submission with every requested value explicitly null returns control to the authored question. Missing keys, rejected evidence and failed tools can still receive a repair pass.
* Lexical evidence is weaker than consent. “Is Friday available?” contains Friday. Require a selection or confirmation before a consequential action. Mixed questions that need normalization may require an explicit field list. The café checks literal item and day, uses an exact weekday resolver and only drafts an order.

## Upgrade decision and effort

The baseline already used AI SDK 7. Its Bun override pinned 7.0.74. The workspace now uses 7.1.14, OpenAI 4.0.140, provider 4.0.43, provider-utils 5.0.96, and OTel 1.0.205. Zod 4 resolves to 4.6.7 across the workspace. The Workers test dependency retains its own Zod 3. In an isolated trial, mixing 4.4.3 and 4.6.7 produced different AI SDK type identities and broke Pi tool schemas and cart quantity inference. Mixing a new OpenAI provider with old utilities also failed to load a module. Update the family together and test a fresh install.

| Work | Estimated engineering time | Status |
| --- | ---: | --- |
| Align Bun dependencies, compile packages and examples, replay provider and Workers cases | 1–2 days | Implemented and checked locally |
| Migrate the nine direct `generateObject` call sites to typed output, starting with the shared instrumented wrapper | 1–2 days | Optional follow-up, deprecation warning observed |
| Validate a separate AI SDK 6 starter and its UI/tool protocol using the [migration guide](https://ai-sdk.dev/docs/migration-guides/migration-guide-7-0) | 2–4 days per distinct integration | Separate from this workspace |
| Reconcile the legacy pnpm lock and verify a preview Worker with real credentials, reconnects and alarm recovery | 1–2 days | Before release |

These are planning estimates for one engineer. The checked-in pnpm lock still describes AI SDK 6.0.237. Bun is the verified installation path. An isolated pnpm 12.21.0 refresh ignored the legacy override location, proposed seven minimum-release-age exceptions, and changed 19,214 lockfile lines. I left those generated changes out. Move the reviewed overrides into pnpm-workspace.yaml and verify its workspace selection before regenerating the release lock. Existing applications must align their own provider and telemetry versions because root overrides do not travel with an npm package.

## Which pieces to borrow

A separate Node probe alternated six pairs using the same one-word prompt, model, effort, endpoint and storage setting. It checked the wire configuration, one HTTP 200 and the exact answer on every call. Both adapters passed. This measures a live streaming path, including network and model time. It does not measure isolated framework overhead, tools, safety or recovery.

| Probe | First text median | End median | Range to end |
| --- | ---: | ---: | ---: |
| AI SDK 7.1.14 + OpenAI 4.0.140 | 452 ms | 604 ms | 485–1,123 ms |
| TanStack AI 1.15.0 + ai-openai 1.5.0 | 449 ms | 500 ms | 457–554 ms |

* [AI SDK loop controls](https://ai-sdk.dev/docs/agents/loop-control) and [ToolLoopAgent source](https://github.com/vercel/ai/blob/main/packages/ai/src/agent/tool-loop-agent.ts) offer per-step preparation, stopping and typed tools. Keep provider adapters, streaming, usage, abort signals and UI conversion. Call one model step at a time so a second automatic loop cannot bypass approvals or spend another request.
* [TanStack's agent cycle](https://tanstack.com/ai/latest/docs/chat/agentic-cycle), [middleware](https://tanstack.com/ai/latest/docs/advanced/middleware) and [chat implementation](https://github.com/TanStack/ai/blob/main/packages/ai/src/activities/chat/index.ts) are useful for separate iteration and tool budgets, thread identity, client tool continuation and typed event streams. Translate Kuralle events into AG-UI only for an actual client. TanStack defaults to parallel server tools. Preserve Kuralle's explicit parallel-safety checks for effects.
* [Pi's loop](https://github.com/earendil-works/pi/blob/main/packages/agent/src/agent-loop.ts) separates input that should steer the next step from follow-up work queued after the turn drains. Borrow that distinction and the conversion boundary between internal history and model messages. Reviewed 1.10.0, while Kuralle's tested adapter remains on 0.82.1. A Pi major upgrade requires its own parity run.
* [Building Effective Agents](https://www.anthropic.com/research/building-effective-agents) informs the split between predictable workflows and open-ended conversation. The [Unit of Work chapter](https://www.cosmicpython.com/book/chapter_06_uow.html) informs the commit boundary around each durable transition. External payments still need provider idempotency and reconciliation.

## Blueprint for one portable loop

Today [hostLoop](../../packages/core/src/runtime/hostLoop.ts) routes, [ModelTurnLoop](../../packages/core/src/runtime/channels/ModelTurnLoop.ts) defines a whole turn, [AiSdkModelTurnLoop](../../packages/core/src/runtime/channels/AiSdkModelTurnLoop.ts) drives streaming, and [PiModelTurnLoop](../../packages/pi-driver/src/PiModelTurnLoop.ts) delegates continuation to Pi. Keep the public driver boundary while moving the continuation decision into a single reducer.

```text
authenticated input + conversation revision
    → claim input and read checkpoint
    → resolve selection, local slots, corrections or pending approval
    → decide(state, event)
        ask / answer locally  → emit once and checkpoint
        need model            → stream one step through the chosen provider
        need tools            → authorize, journal, run, reconcile results
        wait                  → persist resume token and release the worker
        done                  → checkpoint final state and close the stream
    → feed each result back into decide
```

1. **Input and interruption.** Each conversation has one writer, a revision, and an input ID. Duplicate delivery returns the recorded result. Corrections interrupt only interruptible inference or reads. Drop stale deltas by revision. Queue follow-ups after current work finishes. A superseded write still needs reconciliation.
2. **One step contract.** Pass model messages, allowed tools, output schema, deadline, abort signal and remaining budgets. Return normalized deltas, validated calls, usage, finish reason or failure. Keep router decisions and extraction silent. Expose visible text only after the relevant safety and routing checks.
3. **Effects and recovery.** Reuse [the dispatcher](../../packages/core/src/runtime/channels/executeModelTool.ts). Run independent, explicitly safe reads concurrently with a cap. Serialize mutations. Journal intent before dispatch, reuse a stable idempotency key, then persist results and the next cursor. After an uncertain external write, query its status or pause for review. Never blindly repeat it.
4. **Delivery.** Persist the resumable cursor independently of the socket. Adapters project the same ordered events to SSE, Cloudflare chat, messaging and optional AG-UI. Slow clients get backpressure and a replay cursor. Only one component owns conversation history.

### Hosting

The [Cloudflare runtime](https://developers.cloudflare.com/agents/runtime/) supports composing capabilities on a plain Durable Object. The [Flue integration](https://blog.cloudflare.com/agents-platform-flue-sdk/) shows how a separate harness can use that runtime. Keep platform imports in the adapter.

| Host | Responsibility |
| --- | --- |
| Existing [KuralleAgent](../../packages/cf-agent/src/KuralleAgent.ts) | Use AIChatAgent for chat persistence, sockets and transport resume. The adapter now targets agents 0.37.1 with ai-chat 0.13.0. Its peer minimum is 0.37.0. The old chat package imported a removed TurnQueue. A small shared serial queue preserves inbound ordering. |
| Optional thin Worker | Authenticate before routing through `agents/routing`. Derive the named Durable Object from tenant and thread. Use `Lifecycle.install(this)` with only the required scheduler or WebSocket capabilities. Store journal and revision in DO SQLite. Treat a fiber stash as a run ID and cursor. On recovery, resume from Kuralle's committed journal. |
| Node 22+ | Use the same runtime and event contract with HTTP/SSE, a durable store, a per-thread lease and a wake worker. In-memory storage is sufficient for the demo. A process restart requires a persistent journal in production. |

Treat request-body user IDs as untrusted until bound to the authenticated principal. A local promise queue serializes overlapping requests within one instance. The durable ledger handles retries and restarts. Defer code execution, a filesystem and sandboxing until a real agent needs them.

### Rollout and stopping conditions

* **2–3 days** to replay saved provider events through a pure next-step decision function behind the current SPI. Compare outcomes, prompts, side effects, token counts and emitted events. Shadow runs consume recorded results and cannot execute tools.
* **3–5 days** to move the AI SDK and Pi continuation paths onto that function and remove duplicate stop and retry logic. Keep Pi's existing driver until approval, cancellation, parallel tools and extraction pass the same suite.
* **3–5 days** to exercise interruptions and durable recovery on a Node process and a preview Worker. Kill each host before and after a tool write, replay the inbound message, reconnect midway and resume an approval twice.
* **2–4 days** for a measured canary and removal of the replaced branches. Total estimate for the loop is 10–17 engineer-days, separate from the dependency work.

Ship only if replay agrees on every consequential effect, no rejected field reaches a draft, no duplicated write occurs, and live paired samples improve first-text or completion latency without reducing task success. Collect at least 100 interleaved sessions per variant before comparing p95. Report cold starts, provider time, tool time and persistence separately. Keep the existing driver if the new design only improves a synthetic microbenchmark.

## Reproduce

From a complete checkout, export `OPENAI_API_KEY` in the shell. These commands create an isolated installation and make billable calls. The benchmark leaves the SDK's product defaults under the control of the application.

```sh
bench=$(sh research/kuralle-agent-framework-audit/paths/prepare.sh)
cd "$bench"
N=3 bun run.mjs live-luna.jsonl --live
N=3 bun luna-cafe.mjs cafe-luna.jsonl
```

Local verification covered a frozen Bun install, the ordered package build, all 23 app TypeScript configurations, lint, 1,485 core tests, 111 Cloudflare adapter tests, 21 Pi tests and 31 workerd tests. Workers coverage includes SQLite, alarms, approval resume and event parity. No production deployment or production load test was performed.
