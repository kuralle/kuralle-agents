# Choosing a Kuralle conversation path

[December 19 implementation, multilingual evaluation and complete trace table](../CONVERSATION-LOOP.md)

[December 18 Luna results, extraction fix and portable loop design](../LUNA-LOOP.md)

**Historical baseline.** [See the runtime changes and paired measurements](./CHANGES.md). To reproduce the original behavior and example flags, use commit `e10be21`.

December 17, 2026 · core `8005ee5` · Bun 1.3.10 · AI SDK 7.0.74

**The biggest opportunity is deciding when a model needs to act.** On a known menu lookup, a direct flow checked the tool result and returned an authored reply in 9.86 ms. Asking a model to choose the tool and compose the answer took 1,999 ms. The direct flow assumes the caller already knows the task and the response format. It does not solve free-form intent recognition. I found no evidence of a 10× improvement across a whole conversation.

[Open the trace viewer](../../../runs/agent-paths/traces.html) · [All 206 measurements by case and profile](./summary.csv) · [Case definitions](./cases.mjs) · [Raw samples](./data)

The viewer is a local build artifact. Run `python3 research/kuralle-agent-framework-audit/paths/report.py` from the repo root to recreate it from the included data. It works offline. Choose a run set, search for a case, then change the run to see individual timings. For the café, filter by `3 ·` to compare replies to the same input.

## What to build first

1. **Give one conversational agent responsibility for the reply.** Supply predictable context before generation. Add a separate routing decision only where a policy or an actual ambiguity requires it. When a trusted caller already knows the agent or flow, use the explicit target after validating access. Keep required approvals, tool policies and handoff checks in force.
2. **Separate collecting data from talking to the user.** Let the extractor submit partial fields. Give the flow responsibility for asking about just the missing information. Check for negation, corrections and additional questions before accepting fields. For a confirmed selection, use its ID. Respond with a receipt only after the action succeeds.
3. **Measure the session store on the actual host.** Count round trips by turn and separate run journaling from session persistence when remote reads dominate. Before changing storage, verify replay, concurrent writes and recovery after an interrupted tool call.
4. **Keep slow work off the reply path when safe.** Parallelize independent reads marked safe. Defer optional memory extraction only if the next turn can tolerate stale data and the host will finish the job.

## Where the time went

Medians for three runs per case in the live matrix, in milliseconds. The provider was GPT-4.1 mini. Actions and search were local fixtures with a 5 ms timer. Zero-request rows ran in the same matrix without contacting the provider.

| Case | Requests | First text | Complete | Complete range |
|---|---:|---:|---:|---:|
| `auto-search` | 1 | 478 | 571 | 549–660 |
| `tool-search` | 2 | 1,469 | 1,686 | 1,615–1,875 |
| `headless-action` | 0 | 9.50 | 9.86 | 9.43–13.21 |
| `lookup` | 2 | 1,864 | 1,999 | 1,812–2,129 |
| `collect-local` | 0 | 1.10 | 1.38 | 0.89–2.69 |
| `collect-model` | 1 | 1,039 | 1,039 | 983–1,065 |
| `answer-transfer` | 2 | 2,324 | 2,487 | 2,285–4,509 |
| `mixed-binding-transfer` | 3 | 3,899 | 4,001 | 3,678–4,537 |

**Retrieval was the clearest like-for-like result.** Both modes searched the same in-memory document once and returned BLUE in all six runs. Retrieving before generation saved one model request and took about a third of the time. Use this when the need for context is predictable. The test says little about expensive remote search or requests that need no search.

**A handoff spent less than a millisecond in the transfer tool.** In `mixed-binding-transfer` run 1 the host classified from 1–899 ms. The next model chose a transfer from 901–2,145 ms. The tool took 0.82 ms. The specialist started at 2,147 ms and its first text arrived at 3,589 ms. The turn closed at 3,678 ms. The live comparison has overlapping ranges and different agent configurations. With identical scripted decisions, adding a binding flow to `mixed-transfer` increased requests from two to three and paced time from 34.4 to 47.3 ms.

**Count at both the runtime and provider boundaries.** The `supervisor` tool made its own model call, giving three HTTP requests and two runtime model events. And in the slowest `chat` run, headers arrived at 329 ms but first visible text took 4,909 ms. These measurements locate the wait inside the streamed request. They cannot separate provider queuing, generation, network buffering and SDK processing.

## A real conversation failure

In the [five-turn café example](../../../packages/core/examples/flows/jev-router-multiturn.ts), the user interrupted an order to ask about the special, then said “ok a cardamom bun then”. The baseline asked for the item again in all three sessions. The extractor had instructions to ask a question, while the flow expected a silent tool submission. Without progress, [digression handling](../../../packages/core/src/flow/collectDigression.ts) could call the built-in classifier even when the injected router recorded zero checks.

| Baseline router with… | Asked only for day on turn 3 | Turn 3 requests | Turn 3 median | Session requests | Session median |
|---|---:|---:|---:|---:|---:|
| Original instructions | 0/3 | 2 | 1,620 ms | 14 | 14.384 s |
| `--extract-only` | 3/3 | 2 | 1,901 ms | 14 | 12.864 s |
| `--single-submit` | 3/3 | 1 | 1,105 ms | 13 | 14.113 s |

The prompt fixed the repeated question. A one-step extraction budget also removed a follow-up call but can prevent repair after a malformed or incomplete submission. Keep this opt-in. Session totals overlap and the variants ran in separate blocks. The demo has no order-placement tool, so its generated confirmation cannot establish that an order was placed. [Inspect all 45 turns](./data/cafe.jsonl).

## Local and storage measurements

With no added delay, the median / p95 was 0.39 / 0.65 ms for an authored reply, 0.95 / 1.38 ms for chat, 1.96 / 3.03 ms for lookup, 3.81 / 4.54 ms for chat with 100 prior messages of 480 characters each, and 3.96 / 9.76 ms for a skill plus resource read. These include the scripted model, SDK, instrumentation and local store.

| Scripted test | Default median | Alternative median | What changed |
|---|---:|---:|---|
| Four 5 ms reads, paced model | 63.94 ms | 45.09 ms | Parallel execution, same two model requests |
| Memory extraction, paced model | 38.56 ms | 19.02 ms | Callback completes in background, still two requests |
| Lookup, no delays | 1.96 ms | 2.06 ms | Separate SQLite run journal |
| Lookup, delayed session store | 109.74 ms | 33.43 ms | Same journal change |
| Chat, delayed session store | 86.34 ms | 30.44 ms | Same journal change |
| Direct action, delayed session store | 90.35 ms | 17.00 ms | Same journal change |

The default session-backed run journal made 25 session reads and 17 saves for `lookup`. With [SqlRunStore](../../../packages/cf-agent/src/SqlRunStore.ts) the same turn made 7 reads, 4 saves and 31 local SQLite statements. Only session reads and saves incurred the artificial 2 ms timer. This demonstrates sensitivity to remote round trips. It is not a production Cloudflare or Postgres benchmark. Parallel reads also raised the median number of session calls from 66 to 73.

## Coverage and gaps

[deriveAgentShape](../../../packages/core/src/runtime/deriveAgent.ts) distinguishes three independent capabilities. These eight combinations cover that decision table. A local flow by itself makes the agent an answering agent. A pure dispatcher has targets alone.

| Local answer surface | Flows | Targets | Representative cases |
|---|---|---|---|
| No | No | No | `empty` returned no text |
| Yes | No | No | `chat`, `tool-only`, `lookup` |
| No | No | Yes | `routes-only`, `children-only`, `handoffs-only` |
| No | Yes | No | `flow-only` |
| Yes | Yes | No | `flow-keep`, `flow-enter`, `binding-enter` |
| No | Yes | Yes | `flow-and-child` |
| Yes | No | Yes | `answer-keep`, `answer-transfer` |
| Yes | Yes | Yes | `mixed-keep`, `mixed-transfer`, `mixed-binding-transfer` |

The 90 cases also exercise direct flow entry, inline control, dynamic and JSON definitions, plugins, artifact binding, approvals and signals, resumes, selection IDs, local and model extraction, skills and resources, workspace access, retrieval, working memory, compaction, guardrails, policy, traces, custom loops, Pi and loopback MCP. The Pi stream was scripted. MCP used a real SDK client and local stub server. These are representative executions, not every cross-product of user code, tools and configuration. The matrix excludes cold builds, deployment CLI, audio, UI transport, external databases, remote MCP, concurrent load and production traffic. The checkout already lacked `packages/build`.

### Failures to address before optimizing

- **Input guards.** In `guarded-template` and `guarded-collect` a configured blocking input processor never ran. The latter proceeded to field submission. Ordinary `input-block` stopped. Review the scope of [TextDriver](../../../packages/core/src/runtime/channels/TextDriver.ts) against [direct flow execution](../../../packages/core/src/flow/runFlow.ts). Enforce required inbound checks before either path processes user input.
- **Free text.** The local enum resolver accepted “not friday” as Friday and completed “Friday, and is the bun gluten free?” without addressing the question. The 1.38 ms result applies to a clean field only.
- **Empty configuration.** `empty` silently completed. These five flagged cases are retained in both scripted profiles. A warning in the viewer marks a behavior problem.
- **Five additional [edge probes](./data/edges.jsonl).** The reply path rejected a raw AgentPrompt and async instructions. Pre-rendered strings and sync functions worked. Wake without history failed with empty messages. A dynamically registered flow worked via model entry but direct entry failed [static flow validation](../../../packages/core/src/runtime/openRun.ts). A fresh headless generated reply with inline control emitted errors and then `done`. Check error events as well as completion.

## Method and replay

The two main scripted sets each contain 90 cases × 20 observations with one excluded warmup per case and rotating order, collected in batches of 75 and 15 cases. The delayed-store comparison adds 8 × 20. That gives 3,760 measured scripted turns. The live matrix adds 18 × 3 turns without warmups. Nine separate five-turn café sessions bring the live experiment to 99 turns and 195 provider requests. Inputs were synthetic. The café runs used temporary instrumented copies equivalent to the example flags, with HTTP timings captured separately. The sample size supports tracing individual paths, not ranking providers or estimating live p95.

The [recorder](./recorder.mjs) starts just before `runtime.run` and stops after draining events and awaiting the handle. First text is the first nonblank delta. Setup, registration, schema creation, connection and user wait are outside the clock. Resume cases include the prior turn under `setup`. Session spans can overlap and must not be added to wall time. The harness waits for the background callback after the timed interval. Request counts include nested model calls. Control events only count the runtime's marked subset. Token fields come from runtime events and may miss nested calls. CSV values are independent medians and nearest-rank p95 where n=20. The café logs have event order and per-request time to headers, without individual event timestamps.

Run these commands from the repo root. [prepare.sh](./prepare.sh) copies the required source into a temporary directory, installs the [benchmark dependencies](./deps.json) there and builds eight packages. It leaves workspace dependencies and lockfiles alone. Bun may warn about a peer dependency and the SDK's deprecated image part. The offline replay was smoke-tested across all 90 cases.

```sh
bench=$(sh research/kuralle-agent-framework-audit/paths/prepare.sh) && cd "$bench"
MODEL_MS=0 CHUNK_MS=0 TOOL_MS=0 N=20 bun run.mjs zero.jsonl
N=20 bun run.mjs paced.jsonl
MODEL_MS=0 CHUNK_MS=0 TOOL_MS=0 STORE_MS=2 N=20 \
  CASES=chat,lookup,headless,headless-action,sql-chat,sql-lookup,sql-headless,sql-action \
  bun run.mjs delayed.jsonl
bun edges.mjs > edges.jsonl
```

Paced mode requests 10 ms per model response, 1 ms between simulated AI SDK stream parts and 5 ms for fixture lookups, retrieval and extraction callbacks. These are timers, so actual durations vary. Use `CASES=chat,lookup N=2` for a subset. Output files must be new.

The following optional commands use a configured `OPENAI_API_KEY` and incur provider charges. Run from the same temporary benchmark directory. Each example invocation runs one conversation. Repeat three times for the same sample size. The example prints timing and events to the console.

```sh
N=3 bun run.mjs live.jsonl --live
export OPENAI_MODEL=gpt-4.1-mini KURALLE_EXAMPLE_PROVIDER=openai
example=../../../packages/core/examples/flows/jev-router-multiturn.ts
bun "$example" --baseline --events
bun "$example" --baseline --events --extract-only
bun "$example" --baseline --events --single-submit
```

To summarize a fresh full matrix in the temporary directory, place the four new JSONL files in its `data/` directory alongside a copy of [cafe.jsonl](./data/cafe.jsonl) and run `python3 report.py`. The viewer labels reflect the recorded revision, date and timer settings. Keep new experiments separate from the original evidence.
