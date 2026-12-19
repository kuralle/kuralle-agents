# What local extraction can and cannot do

19 December 2026 · [Per-turn measurements](./paths/results/turns.csv) · [Per-locale counts](./paths/results/massive.csv) · [Design sources](./LOOP-SOURCES.md)

Use local extraction when a flow knows what it asked for and can recognize the complete answer. The mechanism works across agents. Each agent supplies the meaning of its fields, the acceptable forms and the context where a match is useful. A word appearing in a sentence is weak evidence of what the user wants.

## What runs on a turn

[Collect](../../packages/core/src/flow/collectUntilComplete.ts) computes the missing fields and passes the latest user text and flow state to [the resolver](../../packages/core/src/flow/slotResolution.ts). The resolver is opt-in. It has no language model, external dictionary or automatic translation.

* An enum maps a complete normalized answer or declared alias to one canonical value. A range checks a number against the configured bounds. A path reads structured input or state.
* Competing choices and identical evidence claimed by two fields stay unresolved for clarification. A miss leaves that field in the model's extraction schema. Fields already filled locally are removed. Schema validation still applies.
* A locally complete turn can skip the extraction request. The same turn can still incur calls for routing, a separate question, a tool or a generated reply. A pending correction can reopen previously filled fields.
* Earlier prefix matching could turn “sing” into Singapore. The default is now a complete answer. Sentence matching requires explicit `match: 'mention'`. The old English negation heuristic in this mode cannot protect multilingual prose.

See the [flow guide](../../packages/core/guides/flows.md) for Sinhala, Tamil and Spanish aliases. [Tests](../../packages/core/test/core-flows/tiered-slot-resolution.test.ts) cover mixed scripts, combining marks, Turkish case mapping, native digits, questions, negations and collisions. These are regression checks. The corpus measurements below use externally assigned splits.

## Held-out English dialogue

We used Google's [Schema-Guided Dialogue](https://github.com/google-research-datasets/dstc8-schema-guided-dialogue/tree/e852981ae34990f4358979625854259302feaa78) with every test file, including domains with no eligible fields. These are crowdsourced paraphrases of simulated conversations. The [scorer](./paths/slots.mjs) gets the service, schema and previous labeled state. It predicts before reading the current labels. This assumes correct routing and previous state. It measures new fields, excluding reconfirmations and changes to populated fields.

The test split contained 4,201 dialogues, 42,297 user turns, 46,116 service frames and 32,936 newly populated fields. Among 70,908 missing categorical candidates, 9,069 became populated. Of those, 2,434 were explicitly requested in the preceding system turn.

| Policy | Correct | Incorrect | Precision | Recall |
| --- | ---: | ---: | ---: | ---: |
| [Old prefixes, all candidates](./paths/results/sgd-baseline.csv) | 2,975 | 1,568 | 65.5% | 32.8% |
| [Whole mentions, all candidates](./paths/results/sgd-mention.csv) | 2,642 | 569 | 82.3% | 29.1% |
| Old prefixes, requested candidates | 1,018 | 39 | 96.3% | 41.8% |
| Whole mentions, requested candidates | 943 | 4 | 99.6% | 38.7% |
| [Complete answers, all candidates](./paths/results/sgd-answer.csv) | 1 | 0 | 1 observation | 0.011% |

Precision is correct divided by all assignments. Recall is correct divided by newly filled categorical fields in the stated scope. Incorrect includes a wrong value and a fill with no supporting state change. Broad mention matching abstained 67,697 times and made 50 wrong-value and 519 unsupported assignments. Restaurants alone had 88 correct and 162 incorrect. All four scoped errors were in movies. The requested policy ran the resolver with only requested fields as candidates (`scopedCorrect`, `scopedWrong`). Filtering broad results afterwards yields 912 correct because other candidates can conflict. The dataset supplies the request labels. Kuralle does not infer them automatically. An application can restrict a collect node to the field it actually asked for.

The [development baseline](./paths/results/sgd-dev-baseline.csv) and [development changes](./paths/results/sgd-dev-mention.csv) informed the mention policy. Complete-answer matching was added after seeing the English mention results. Its single English hit provides no usable precision estimate. Even the requested mention policy recovered just 943 of 32,936 new fields across all types. None of these field counts measures avoided API calls.

## Multilingual counterexample

The [MASSIVE 1.1 release](https://github.com/alexa/massive) extends [FitzGerald et al.](https://aclanthology.org/2023.acl-long.235/). We evaluated every test command in all 52 locales, 154,648 utterances in total. These are parallel localized commands, so the examples across languages are related. They are full commands, not answers to a preceding question.

The [scorer](./paths/massive.mjs) uses only training annotations to build per-locale vocabularies. It keeps all fields with up to 50 distinct training forms and offers those seen with the given intent. It assumes the correct intent and never sees test slot labels while predicting. A slot is counted once per command. Matching any labeled literal for that field counts as correct, even for a multi-value annotation. Support is measured against the annotated surface form. This tests automatically induced vocabularies, not manually curated translations or the quality of the fallback model.

| Mode | Correct | Incorrect | Abstained | Precision | Recall |
| --- | ---: | ---: | ---: | ---: | ---: |
| Complete answer | 100 | 121 | 472,333 | 45.2% | 0.46% |
| Mention | 10,438 | 23,503 | 438,613 | 30.8% | 47.9% |

Of 141,349 annotated field occurrences, 21,788 were positive examples among 472,554 candidates. Counts include absent fields. In Tamil, mention matching made 136 correct and 377 incorrect assignments. In Japanese it made 11 correct and 14 incorrect. Sinhala is covered by authored regression tests only. Do not infer reliability in another language from the English dialogue score.

## Latency and outcome traces

We ran the [matrix](./paths/cases.mjs) and [five-turn café](./paths/luna-cafe.mjs) twice from outside the checkout. Each measurement round used three trials per path, with café variants alternating order. The outgoing [recorder](./paths/recorder.mjs) checks GPT-6 Luna, reasoning effort `none` and disabled response storage. Times are medians of elapsed milliseconds. Session times sum the five turns within each trial. All timings include local application and provider work. The fixtures use local tools and memory stores.

| Measurement | Round 1 | Round 2 |
| --- | ---: | ---: |
| Single-field model extraction | 780.1 | 553.0 |
| Single-field local extraction | 1.6 | 1.2 |
| Ordinary chat | 1,817.4 | 521.7 |
| Café day via model | 637.6 | 606.3 |
| Café day via configured mention | 1.4 | 1.0 |
| Full café with model day, 10 calls | 8,242 | 6,930 |
| Full café with local day, 9 calls | 8,215 | 6,089 |

All 108 live matrix runs and 60 café turns passed their checks across both rounds. A separate five-turn Node 22.22.2 replay passed with nine requests and took 8.08 s. The [trace table](./paths/results/turns.csv) contains those 173 turns and 88 offline paths including the intentional empty-agent negative control. First visible text is measured separately from completion. The two live rounds bracketed the multilingual resolver change. Later confirmation, retry and lockfile changes were verified offline. The café explicitly opts into sentence matching for “make it friday”. The local action saved one call. Whole-session medians improved about 0.3% and 12.1% respectively. Provider variance is large and these small trials cannot establish a general 10× speedup.

## Reproduction

Run from the workspace root with the workspace dependencies installed. Extract the [MASSIVE 1.1 archive](https://amazon-massive-nlu-dataset.s3.amazonaws.com/amazon-massive-dataset-1.1.tar.gz) into a temporary directory. The archive SHA-256 was `4cba5faa11c71437928e17cb1b9b3d8b8e727e7ea363a3a9a8045e19c0491577`.

```sh
bench=research/kuralle-agent-framework-audit/paths
tmp=$(mktemp -d)
git clone --filter=blob:none --no-checkout https://github.com/google-research-datasets/dstc8-schema-guided-dialogue "$tmp/sgd"
git -C "$tmp/sgd" checkout e852981ae34990f4358979625854259302feaa78 -- dev test
bun --no-env-file "$bench/slots.mjs" "$tmp/sgd/test" mention > "$tmp/mentions.csv"
bun --no-env-file "$bench/slots.mjs" "$tmp/sgd/test" answer > "$tmp/answers.csv"
bun --no-env-file "$bench/massive.mjs" /path/to/1.1/data > "$tmp/multilingual.csv"
diff "$bench/results/sgd-mention.csv" "$tmp/mentions.csv"
diff "$bench/results/sgd-answer.csv" "$tmp/answers.csv"
diff "$bench/results/massive.csv" "$tmp/multilingual.csv"
```

For the prefix baseline use the same scorer with `packages/core/src/flow/slotResolution.ts` from `552c94d` in a disposable copy. For the runtime trials use [prepare.sh](./paths/prepare.sh), then run `N=1 bun run.mjs output.jsonl` from its printed directory. With an API key in the process environment, `N=3 bun run.mjs live.jsonl --live` and `N=3 bun luna-cafe.mjs cafe.jsonl` incur provider charges. Each output path must be new.

## Implementation boundary

The [source comparison](./LOOP-SOURCES.md) and [original blueprint](./LUNA-LOOP.md) informed this first implementation. [ConversationLoop](../../packages/core/src/runtime/channels/ConversationLoop.ts) owns stop decisions, tool budgets, visible deltas and continuations. [The SDK adapter](../../packages/core/src/runtime/channels/aiSdkStep.ts) performs one inference with declaration-only tools. The default TextDriver uses this loop for both speaking and extraction. Existing custom ModelTurnLoop implementations remain supported. The Pi package and driver selection were removed. Migrate Pi examples to TextDriver with the same step limit.

* **Concurrency.** Ordinary turns queue. A caller can send a fresh `idempotencyKey` and set `supersedes` to a pending conversation input ID in the same session and user scope. Share a [TurnCoordinator](../../packages/core/src/runtime/TurnCoordinator.ts) across runtimes in one process or object. An in-flight protected write can finish. Client text after cancellation is dropped. The host authenticates and binds session and user IDs before invoking core.
* **Delivery.** A retry of the latest completed input returns its recorded text on the handle without rebroadcasting it. Earlier accepted IDs are deduplicated without a result cache. Acceptance alone does not prove completion. A crash during delivery can still require reconciliation. A response stream has a cancellation path. The native Cloudflare client consumes frames for the active request, and the chat adapter retains transport history. See the [plain Durable Object host](../../packages/cf-agent/README.md#plain-durable-object-host) for the journal-backed alternative.
* **Recovery.** The [effect journal](../../packages/core/src/runtime/ctx.ts) handles approved operations and pending writes. The [crash tests](../../packages/core/test/core-durable/h1-crash-exactly-once.test.ts) cover failures after the remote call and before finalization. Use the stable effect key at the remote service and opt into pending retries only when safe. A running step without a safe retry policy requires reconciliation. The host supplies durable storage and wake delivery. Kuralle controls whether an operation can resume.
* **Remaining limits.** There is no distributed writer fence for independent Node processes in this change. A multi-process deployment needs host-side ownership or a lease with storage-enforced fencing. Generic provider timeouts cannot reveal whether a remote write succeeded. Exactly-once outbound delivery, arbitrary historic response replay, and bounded backpressure through every event bus remain outside this slice. The Workers tests run under local workerd. No production deployment was made.
