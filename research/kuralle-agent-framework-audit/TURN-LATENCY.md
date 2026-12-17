# Where a café conversation spends its time

**Historical baseline.** [See the runtime changes and paired measurements](./paths/CHANGES.md). To reproduce the original behavior and example flags, use commit `e10be21`.

December 17, 2026 · Kuralle core at `8005ee5` · Bun 1.3.10 · AI SDK 7.0.74

**Two of the five turns account for eight of the fourteen model calls in a scripted replay.** Start with the mid-order question and the billing handoff. Eliminating both calls on the simplest turn cut median time for the full script by 14.2% with a simulated 25 ms delay per request. The evidence supports a large improvement on selected turns. A 10× improvement across the conversation would require removing or overlapping 90% of the time users wait.

The [90-case investigation](./paths/README.md) adds live café replays, individual traces, storage comparisons and tests of all eight agent shapes.

## What the router timer missed

The [September live comparison](./JEV-FIT.md#29-measured-jev--llm-vs-llm-only-end-to-end) measured 1,308 ms for the median LLM host check and 1,130 ms for Jev, six observations each. In the LLM column the two timed checks sum to about 2.76 s out of 21.8 s. Even making them instant would save only about 13% on those figures. This is an estimate from the published rows, not a paired latency distribution.

The [live example](../../packages/core/examples/flows/jev-router-multiturn.ts) timed only the injected `hostClassify` function. On an aside, [runCollectDigression](../../packages/core/src/flow/collectDigression.ts) defaults to [selectHostTarget](../../packages/core/src/runtime/select.ts), which calls the built-in classifier directly. The billing target keeps this check active even with only one binding flow. I reproduced the extra call with both host choices stubbed. The example now reports first visible text and runtime model calls separately. The baseline host check is already in that count. A direct Jev HTTP request is outside it.

### One possible execution, with scripted model outputs

Each arrow separates provider requests. A tool name means the model requested that tool. Tool execution itself is separate. The baseline uses the stock classifier with scripted verdicts.

| User turn | Provider requests in order | Session gets / saves |
| --- | --- | ---: |
| Start the order | classify → silent extraction | 24 / 15 |
| Ask about today's special | silent extraction → classify → request special → answer | 25 / 15 |
| Give the item | submit item → silent follow-up | 22 / 13 |
| Give the day | submit day → summarize | 25 / 15 |
| Ask about an invoice | classify → request transfer → request invoice → answer | 31 / 22 |

The partial submission on turn 3 leaves the day missing. [Silent extraction](../../packages/core/src/runtime/channels/extractionTurn.ts) allows a second submission. In this script the model asks a question instead. The runtime discards that prose and emits the authored question. Another model might submit more fields, so globally stopping at the first submission would break [multi-step extraction](../../packages/core/test/core-channel/extraction-early-break.test.ts).

On turn 5 the classifier already picked billing. [The host loop](../../packages/core/src/runtime/hostLoop.ts) uses the early verdict only for entry into a binding flow. The answering model still has to request the transfer. This preserves the main model's authority to answer directly.

## What skipping two requests buys

[Offline replay](../../packages/core/examples/latency-bench/conversation.ts) with one warm-up per variant, then 20 fresh sessions per variant in rotating order. All variants assert identical visible messages in order, collected values, actual lookups and final agent. Each checks runtime model events against provider calls. Tools are local fixtures. No order is submitted to a real backend.

| Variant | Model calls | Turn 4 first text p50 | Turn 4 p50 / p95 | Five turns p50 / p95 |
| --- | ---: | ---: | ---: | ---: |
| Baseline | 14 | 64.89 ms | 66.37 / 97.17 ms | 464.24 / 521.40 ms |
| Authored summary via `reply.response` | 13 | 32.22 ms | 33.26 / 65.26 ms | 432.10 / 508.63 ms |
| Also resolve weekday locally | 12 | 0.89 ms | 1.24 / 4.01 ms | 398.20 / 446.64 ms |

These are synthetic timings with a 25 ms sleep per provider request, no inter-chunk timers and in-process storage. The 53.5× turn speedup depends on the simulated delay. With no added delays the same turn went from 3.23 to 0.99 ms. Neither measures live inference, time to audio or production throughput. The stable result is two eliminated requests. Tail estimates from 20 sessions are noisy.

**Do not deploy this weekday matcher on arbitrary text.** In the replay, replacing “make it Friday” with “not Friday” still produced a Friday summary. [The enum resolver](../../packages/core/src/flow/slotResolution.ts) searches tokens and prefixes. The benchmark prints a standalone probe for this failure. Use a validated selection ID or an exact whole-answer match for a bounded field. Leave negatives, corrections, compound requests and ambiguous language to the fallback. Use trusted display labels in authored summaries. The demo summarizes collected preferences. An actual order confirmation requires a successful committed order.

### Storage can dominate the framework

The baseline made 127 reads and 80 saves through `MemoryStore`. [SessionRunStore](../../packages/core/src/runtime/durable/SessionRunStore.ts) reads and saves the session for each journal mutation, including [usage updates](../../packages/core/src/runtime/turnTokenUsage.ts). With zero model delay, adding a requested 2 ms sleep per store operation moved the baseline five-turn median from 34.56 to 827.22 ms. Timer scheduling adds overhead. This sensitivity test does not predict database latency. Even the fully local fourth turn had 28 store operations.

Measure actual get/save spans in the deployment before redesigning persistence. [Cloudflare already supplies a separate run store](../../packages/cf-agent/src/KuralleAgent.ts). For a remote session-backed journal, benchmark a colocated run store, then coalesce adjacent bookkeeping writes inside a version-checked transaction. Preserve lease checks, durable reservations before external actions, finalization, and resume boundaries. Test crash recovery and concurrent writes before rollout.

## How to make the agent more conversational

1. **Let one turn carry an answer and a question.** Try “Friday, and do you have a gluten-free bun?” Today [making extraction progress suppresses the aside](../../packages/core/src/types/input.ts). Keep that rule for leaving the flow. Separately allow a validated field update and a pending question together. Retain Friday, answer from the menu, then ask only for what is still missing. A blocking question should pause checkout.
2. **Try a single structured decision for ambiguous input.** Pilot an opt-in alternative to silent extraction followed by classification. Return field updates with evidence, an optional question, and a requested action from the currently available IDs. Validate the schema, evidence, flow eligibility and policy in Kuralle. Reuse the existing durable tool executor. Render simple outcomes directly and call the speaking model for explanations. Preserve the existing path for uncertainty and retries. This could remove the separate classifier on turn 2. [AI SDK structured output](https://ai-sdk.dev/docs/ai-sdk-core/generating-structured-data) supports the typed result. [Airbnb's production study](https://arxiv.org/abs/2609.05758) reports better action selection with server-validated IDs and a precision/recall trade-off for entity selection.
3. **Give routing one explicit owner.** Share classification plumbing between the host and asides while preserving different eligible targets. Reuse a verdict only for the same input, context and eligible targets. Test direct dispatch for explicitly binding specialist routes, keeping advisory routes advisory. This avoids turning a weak billing guess into an unwanted transfer.
4. **Keep voice responsive during slow work.** In the voice adapter, let the conversation continue during read-only lookups. Attach results to the input revision, discard stale results on correction, and commit only delivered speech to conversational history. Keep irreversible actions behind confirmation and the effect journal. [OpenAI's GPT-Live design](https://openai.com/index/continuous-voice-interaction-with-gpt-live/) separates continuous audio from asynchronous work. [Google's live agent architecture](https://cloud.google.com/blog/topics/consulting/a-reference-architecture-for-live-multimodal-agents) also describes non-blocking tools.

For a live decision, replay representative conversations from the deployment region. Compare p50/p95 first useful text and completed turn time, model calls, store time, cost, correct fields, answered asides, unnecessary transfers and duplicate effects. Include negation, corrections, mixed intent, interruptions and retry after failure. A faster response that silently drops the question fails the comparison.

## Reproduce

Run from the workspace root with core dependencies installed. Each command tests all three variants. Set `PAIRS` to change the sample count or `TRACE=1` for individual turns.

```sh
bun packages/core/examples/latency-bench/conversation.ts
MODEL_MS=0 bun packages/core/examples/latency-bench/conversation.ts
MODEL_MS=0 STORE_MS=2 bun packages/core/examples/latency-bench/conversation.ts
```
