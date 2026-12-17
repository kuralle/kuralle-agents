# Jev / System One models — mechanism study and Kuralle fit

**Research date:** 2026-09-17
**Subject:** TypeSafe AI `Jev` (model `jev-latest`, Gateway id `typesafe-ai/jev`), early access since 2026-09-15
**Repo state:** `d5b948c` + staged `collectUntilComplete` change
**Companion docs:** [README.md](./README.md) (audit), [BLUEPRINT.md](./BLUEPRINT.md), [DEPLOYMENT-PORTABILITY.md](./DEPLOYMENT-PORTABILITY.md)

---

## 1. Verdict first

**Jev does not answer any P1 finding in the audit.** Every P1 is a structural
defect — provenance, delivery, terminal state, durability authority, effect
uncertainty, schema validation, fencing. A model cannot fix a missing data
field or a non-atomic commit. Treating Jev as an answer to them would be exactly
the patch-now-fix-later move this repo forbids.

**Jev is, however, the correct implementation for a specific layer Kuralle
already has and currently implements badly: the control path.** Kuralle's
routing, digression, confirm-parse, choice-match, gate-judge and eval-scorer
callsites all do the same thing — take conversation state, produce a *bounded
typed decision* — and today each does it with either a hand-maintained lexicon
or a full autoregressive `generateObject` round trip carrying a self-reported
`confidence` number. That is the single worst-fit workload for a chat model and
the single best-fit workload for Jev.

Three-line summary of the fit:

- **Flows:** yes, and more than you guessed — `decide.choices`, collect
  digression, confirm gates and tier-0 slot resolution are all Choice/Noul in
  disguise. The `ChoiceOption[]` type already exists.
- **Policy/guardrails (P2-2):** the most valuable fit. A 100 ms typed supervisor
  changes the *compile-time rule* in `CompiledPolicyPlan`, not just the runtime
  cost. It makes a per-sentence output gate legal on the voice lane for the
  first time.
- **Evaluation (P2-4):** the cheapest, lowest-risk, highest-leverage fit. The
  audit calls the behavioural corpus Kuralle's weakest dimension; Jev makes
  LLM-judged scorers cheap enough to run on every CI push.

Everything else is either a no, or a trap. Both are enumerated below.

**Probed live on 2026-09-18** (§2.6). On our own confirm-gate cases Jev scores
24/25 against `parseConfirmation`'s 19/25, and **every error falls below a 0.75
confidence floor** — 21/21 correct above it. On the P1-1 digression geometry it is
16/16 with zero false transfers, and the flow opener that the audit says kills a
flow today comes back *uncertain on the routing question but 0.02 on "does this
leave the topic"*. Fan-out is free (40 questions cost the same second as 1); the
published 70–500 ms latency is not reproducible from here (~1 s, network-bound);
and the ~32k state budget is real, enforced, and worth 3.3 s when you fill it.

---

## 2. What Jev actually is

### 2.1 The claim

TypeSafe AI came out of stealth on 2026-09-15 with $40M seed led by DCVC.
Founders: Diogo Almeida (InstructGPT co-author, ex-OpenAI), Erik Gafni,
Sasha Sheng. They name a new model class — **System One models** — after
Kahneman's fast/intuitive system, and released `Jev` as the first one.

The thesis: frontier LLMs are optimised by RLHF for *human preference over
generated text*. Software does not want text. It wants a value to branch on.
Every production pipeline therefore pays for autoregressive decoding, then
parses, validates, repairs and retries a string it never wanted. TypeSafe's
answer is to delete the string.

### 2.2 The mechanism

Jev takes one **state** and a map of **typed questions**, evaluates every
question *independently and in parallel against the same state*, and returns
typed values with probability distributions. There is no token stream, no
tool-call protocol, no prose. Three primitives:

| Primitive | Input | Returns |
| --- | --- | --- |
| **Choice** | map of option id → description (1–255 options) | `choice` (one of the keys), `probabilities` over all options, `confidence` |
| **Score** | ordered rubric levels (2–10) | fractional `score` in `[0, levels-1]` = probability-weighted mean, `probabilities`, `confidence` |
| **Noul** | optional true/false descriptions | `noul` — the estimated probability that the statement is true (0–1) |

Training is **RLCD — Reinforcement Learning for Calibrated Decisions**, stated
to optimise for epistemically honest probabilities rather than human preference.
The architecture and recipe are not public; there are no open weights.

The key structural property is not speed, it is that **the output alphabet is
the question's own key set**. Jev cannot return a fourth department when you
gave it three. That is a type guarantee, not a behavioural one.

### 2.3 Wire shape

`POST https://api.typesafe.ai/v1/systemone`, Bearer auth. Verified against the
shipped AI SDK provider source (`packages/typesafe-ai/src/typesafe-ai-evaluation-model.ts`
in `vercel/ai`), not just the docs:

```ts
// @ai-sdk/typesafe-ai 3.0.2, ai 7.0.105+
import { typeSafeAi } from '@ai-sdk/typesafe-ai';
import { experimental_evaluate } from 'ai';

const result = await experimental_evaluate({
  model: typeSafeAi.evaluationModel('jev-latest'),
  state: { message: 'I was charged twice. Please refund the duplicate.', order: { amount: 49 } },
  questions: {
    department: {
      type: 'choice',
      instructions: 'Which team should handle this?',
      criteria: { billing: 'Charges and refunds', technical: 'Bugs and outages', other: null },
    },
    severity: {
      type: 'score',
      instructions: 'How severe is the issue?',
      criteria: ['Cosmetic', 'Workaround exists', 'Blocking; no workaround'],
    },
    requestsRefund: { type: 'boolean', instructions: 'Is the customer requesting money back?' },
  },
});

result.answers.department.choice;                        // 'billing' | 'technical' | 'other'
result.answers.department.probabilities?.['billing'];    // 0.94
result.answers.requestsRefund.probability;               // required, P(true)
result.providerMetadata.typesafe.confidence.department;  // separate statistic
result.rounding;                                         // { probabilityDecimals: 2, scoreDecimals: 2 }
```

Notes that matter for us, straight from the provider implementation:

- `boolean` is renamed to TypeSafe's `noul` on the wire; the SDK maps it back.
- Choice >255 options and Score >10 levels throw `InvalidArgumentError`
  **before** any I/O — a compile-time-ish check we can piggyback on.
- The SDK validates that distributions sum to 1 and that the weighted score
  agrees with its distribution, allowing for declared rounding. Invalid provider
  output is **rejected, never silently normalised**. That is the behaviour we
  want at a deterministic boundary.
- `providerOptions.typesafe.*` is currently unsupported and produces warnings.
- Gateway (`typesafe-ai/jev`) supports Zero Data Retention and No Training via
  `providerOptions.gateway`.

### 2.4 The numbers, separated by who is claiming them

**Vendor-published, vendor-run:**

| Metric | Value |
| --- | --- |
| Input price | $0.042 / MTok ($42 per billion) |
| Output price | free |
| End-to-end latency | 70–500 ms |
| Headline vs LLMs on their workflow evals | 193.6× faster, 444.6× cheaper |
| Structured-output error rate | 0% (by construction) vs 0.58%–45.5% for compared LLMs |

**Vendor-published accuracy (their 4-workflow eval, agreement with frontier-model
reference answers — not ground truth):**

| Workflow | Jev | GPT-5.6 Terra | GPT-5.6 Sol |
| --- | --- | --- | --- |
| 4-workflow average | 67.8% | 67.9% | 74.1% |
| Invoice processing | 61.8% | — | 79.1% |
| Customer service | 76.0% | 72.7% | — |

Read that table twice. **Jev is roughly a mid-tier frontier model on judgement
quality, and it is task-dependent in both directions.** It beats Terra on
customer service and loses to Sol by 17 points on invoices. The 193× is a
speed/cost multiplier, never an accuracy one.

But note what this table is *not* the right comparison for. Kuralle's control
path does not run Sol. It runs whatever cheap fast model is configured as
`ctx.controlModel`. Against that class the trade looks materially better — see
the Flath results below.

**Third-party, primary source read ([Every](https://every.to/also-true-for-humans/mini-vibe-check-typesafe-s-jev-judged-everything-i-ve-written-in-0-7-seconds)):**
4 writing checks across 12 synthetic passages — six clean, six with deliberately
introduced problems. Jev median 0.35 s/passage; Claude Fable 5.1 at high effort
8.83 s (~25×); cost ~580× lower. Jev caught 6 of 7 intended defects, Fable 7 of 7.

The miss is worth quoting, because it is the shape of the failure and not just a
count. One passage proposed *"a shared appointment calendar that parents and staff
teach together."* Fable caught the unexplained action — what does teaching a
calendar mean? — and **"Jev missed it in all three runs."**

That is a semantic incoherence with no keyword signal, which is exactly the class
of judgement §2.5's *literal reading* jaggedness predicts it will fail. Consistency
is not correctness; a repeatable blind spot is a repeatable blind spot, and a
retry does not clear it. n is small (one author, synthetic passages, one task) —
treat it as a shape, not a measurement.

**Third-party, firsthand, against human-labelled ground truth
([Isaac Flath](https://isaacflath.com/writing/six-things-i-tried-with-jev), 2026-09-16).**
Six tasks on his own eval sets, every one compared against **Gemini 3.5 Flash** —
which matters more than the vendor table, because Flash is the *control-model
class* Kuralle actually uses (`ctx.controlModel`, `agent.routing.model`), not Sol.

| Task | Jev | Gemini 3.5 Flash | Jev median | Flash median |
| --- | --- | --- | --- | --- |
| Fact-checking script claims | 24/24 | 24/24 | 0.41 s | 1.68 s |
| News-feed relevance judging | **6/10 worth reading** | 2/10 | — | — |
| Reranking top-8 PDF passages | right passage first ~7 of ~12 (was 1) | — | — | — |
| Citation agrees/disagrees/irrelevant | caught a planted fee change | — | — | — |
| Open-coded review-note categorisation | 24/28 vs his own labels | 25/28 | 0.35 s | 4.85 s |
| Root-cause category from a full agent trace | 19/24 | 20/24 | 0.52 s | 4.23 s |

**The pattern is parity-minus-one at 4–14× the speed**, with one large outlier in
Jev's favour on relevance judging. Caveats, stated because he does not: n is
10–30 per task, one author, his own sets, one comparator. And task 6 is
internally inconsistent — the prose says 19/24 and 20/24, the table under it says
9/14 and 10/14. I use the prose figures and flag the discrepancy rather than
pick the flattering one.

Task 6 also cuts against the *large irrelevant state* jaggedness: he fed entire
execution traces and still got 19/24. Worth testing before we believe either
claim.

TypeSafe deliberately publishes no general leaderboard numbers and dates its
workflow evals as snapshots it intends to retire, to avoid benchmark-chasing.
The consequence for us is that **there is no external number to lean on — we
must evaluate on our own labelled data or not adopt.**

### 2.5 What it cannot do (published jaggedness, Jev 1.13)

TypeSafe ships a failure-mode document. Condensed, with our exposure noted:

| Failure mode | Our exposure |
| --- | --- |
| Not a calculator; counts unreliably | Order totals, quantities — **do arithmetic in code** |
| Reads dates as text, not ordered quantities | Delivery-date flows — **extract parts, compare in code** |
| Weak numeric calibration; cannot interpolate score levels | Use Score for thresholds only, never magnitudes |
| Accuracy falls as state grows with irrelevant content | **Never pass raw `run.messages`.** Project state per question |
| Literal reading of negation/scoping/implied conditions | Route `when` strings must be written as explicit criteria |
| Double negatives and indirection degrade | Rewrite instructions directly |
| Adversarially-authored content can steer answers | Jev is a guardrail, not an adversarial boundary — same caveat already true of `allowed-tools` in `AgentConfig.skills` |
| Cannot generate text | No extraction, no prose, no `reason` strings |

Additional hard limits: state is string / JSON object / array of text only —
**no images, audio or video yet**; questions in one request are independent, so
a question that needs an earlier answer requires a second round trip.

On request size: the budget is documented on
[`primitives`](https://docs.typesafe.ai/primitives.md) (not `api`) as
"around 32,000 tokens, roughly 150,000 characters of English text", shared between
state and questions. **Measured and confirmed** — see §2.6.

---

## 2.6 Probe: measured against Kuralle's own tasks

Run 2026-09-18 against `api.typesafe.ai/v1/systemone`, `jev-latest`, with a key
supplied for this evaluation. This is the first evidence in this document that is
about *our* workloads rather than someone else's. It is still small-n and my own
labels — a smoke test that moves decisions, not the J0 corpus.

### Probe A — confirm-gate parsing vs the parser we actually ship

25 labelled replies (en / native-script Sinhala / native-script Tamil / romanised
Singlish and Tanglish / traps), scored against `parseConfirmation` in
`flow/confirmParse.ts` on the identical inputs.

| Design | Correct |
| --- | --- |
| `parseConfirmation` (shipped lexicon) | 19/25 |
| Jev **Choice** over `affirm`/`decline`/`ambiguous`, bare text | **24/25** |
| Jev **Noul** + naive thresholds | 17/25 |
| Jev Noul pair (`asking` gate, then `agreed` thresholds) | 21/25 |

Three things fell out, and the second matters more than the score:

1. **My first Noul design was wrong and the data said so.** `ambiguous` is not a
   probability band. A question back scores `agreed ≈ 0.03` — a confident *no* —
   which naive thresholds read as `decline`. The docs warn about exactly this
   ("a Noul near 0.5 means similar probability for yes and no, not medium
   intensity"). Adding a second Noul (*is the customer asking a question back?*,
   which scored 0.94–0.96 on questions and ≤0.25 elsewhere) recovers most of it,
   but the three-way **Choice matches `ConfirmVerdict`'s actual shape and wins
   outright.** Model the type you already have.

2. **Confidence is a working gate, not a decoration.**

   | Choice confidence | Cases | Wrong |
   | --- | --- | --- |
   | ≥ 0.75 | 21 | **0** |
   | < 0.75 | 4 | 1 |

   Every error in the probe sits below 0.75. That is the most useful result here:
   it turns "act automatically vs fall back" into a threshold with evidence under
   it, which is what §3's second corollary asserted and could not show.

3. **The low-confidence four are precisely what the lexicon exists for.**
   `ow correct eka`, `aama seri panunga`, `epa, wenas karanna`, `no problem`.
   Native-script Sinhala and Tamil replies were all handled correctly at
   confidence ≥ 0.95; **romanised Singlish/Tanglish is the weak spot**, and
   `confirmParse`'s token list is mostly romanised forms. So J4 is not a
   replacement. It is: lexicon as tier 0 for romanised input, Jev Choice above it,
   confidence floor deciding when to re-ask. Each covers the other's blind spot.

   (`no problem` is the shipped parser's own bug: `DECLINE_TOKENS` contains `no`
   and decline is tested first, so it returns `decline` for an affirmation. Jev
   got it right bare-text at low confidence, and wrong once context was added.)

**Adding flow context did not help.** Choice went 24/25 → 23/25. More state is not
automatically better state.

### Probe B — digression classification (the P1-1 geometry)

16 cases against a realistic `place_order` / `collect_delivery` state, asking one
Choice (`answer` / `aside` / `transfer` / `unclear`) plus two independent Nouls.

**16/16 correct. Zero false transfers.** The `leaves_topic` Noul separates with an
enormous margin — 0.92, 0.96, 0.97 for the three genuine transfers, and 0.01–0.07
for all thirteen others. A single threshold at 0.5 partitions the set perfectly.

The interesting row is the P1-1 case itself. `"I want to order a chocolate cake 1kg"`
arriving at a node that asked for an address is genuinely odd, and Jev says so:
Choice `answer` at **confidence 0.43**, `is_answer` 0.03. It is unsure. But
`leaves_topic` is **0.02** — unambiguously *not* a transfer.

That is the safety property worth having. **The flow opener is ambiguous to the
classifier and still cannot kill the flow,** because the gate that ends a flow is a
different question from the one that routes it. Two independent judgements must
agree before a transaction dies. Today's code asks one question, with the active
flow excluded from the options, so "leave the flow" is the only answer available.

**This does not unblock J5.** n=16, my cases, my labels, written by the same person
writing the conclusion; and the opener is safe here partly *because* the state
carried flow context that the real bug's call site does not have. The
`InputEnvelope` is still what guarantees an opener never reaches a classifier at
all. What the probe changes is the design behind that gate: not "Choice
confidence", but **a dedicated `leaves_topic` Noul as the transfer gate**, with
Choice only selecting between answer and aside once transfer is ruled out.

### Probe C — latency, fan-out, and the real limits

| Questions in one request | Median | Input tokens |
| --- | --- | --- |
| 1 | 969 ms | 295 |
| 3 | 1091 ms | 331 |
| 13 | 1080 ms | 514 |
| 40 | **921 ms** | 1027 |

**The fan-out claim is fully validated: 40 questions cost the same wall clock as 1.**
Speculative fan-out is free in latency and nearly free in tokens. Ask everything.

**The latency claim is not validated from here.** ~1 s median, roughly 2× the top
of the published 70–500 ms. Because it is flat across question count, the cost is
fixed overhead — network position, not model compute. CJ (Syntax/Sentry, US)
reports 200–300 ms for the same shape of call, consistent with this being
geography. **No latency number belongs in a compiled policy budget until it has
been measured from the region that will actually deploy.**

Latency *does* scale with state size, which question count does not:

| State | Input tokens | Median |
| --- | --- | --- |
| 51k chars | 9,042 | 1,476 ms |
| 142k chars | 24,832 | 2,403 ms |
| 163k chars | 28,342 | 3,311 ms |
| 224k chars | — | `400 max_tokens_exceeded` |

So the ~32k budget is real and enforced server-side with a clean typed error. And
**a full-state request is a 3.3 s request.** Small state is not only an accuracy
rule (§2.5's *large irrelevant state* jaggedness) — it is the latency rule too.

Cardinality: 255 options OK, 256 → `400 "Too many choices. Must have at most 255
choices."` — server enforcement matches the AI SDK provider's client-side check.
20 concurrent single-question calls all succeeded at median 1,638 ms, so
concurrency adds queueing on top of the fixed overhead.

---

## 2.7 Reference implementations: what four working demos teach

[`dabit3/jev-experiments`](https://github.com/dabit3/jev-experiments) — four latency-focused
demos, each with tests, mocks and a benchmark. Two are our slices already built by
someone else. Read for design, not for code to copy.

| Demo | What it is | Maps to |
| --- | --- | --- |
| `turbo-rerank` | BM25 shortlist → Jev rerank over 50 candidates, with an IR benchmark | **J1** |
| `agent-assist` | Live support copilot: 9 judgements per customer message | **J6**, routing |
| `commit-sentry` | Pre-commit gate; per-finding block/warn policy | **J6**, `NodeVerify` |
| `inbox-blitz` | Email triage vs a keyword-rule baseline, with an adversarial trap corpus | **J0**, **J4** |

### The design move: one question per item, not one question per task

`turbo-rerank` does **not** ask "rank these 50 passages". It builds **one Score question per
candidate** — 50 questions — in a single request, each scoped `"Judge only this passage on its
own; ignore the other candidates."` Plus one Noul: *does any candidate answer the query at all?*

That is the fan-out result from §2.6C turned into an architecture. 50 questions cost what 1
costs, so the expensive comparative judgement decomposes into 50 independent cheap ones, and
code does the sorting. Their default is `BATCHES=1` — all 50 in one request — with batching an
opt-in env knob.

Details worth stealing:

- **Candidates keyed `c01`…`c50`**, zero-padded so keys are prefix-free, referenced from
  instructions as a backticked path (`` `candidates.c07` ``). `c1` vs `c10` would be ambiguous.
- **Two readings of one Score answer.** The probability-weighted `score` is the sort key (fine
  grained); `argmax(probabilities)` is the discrete level for display. We only ever used argmax.
- **Sort tiebreak falls back to the baseline:** `b.relevance - a.relevance || a.bm25Rank - b.bm25Rank`,
  so the judge only reorders where it has an opinion.
- **The "no answer exists" Noul is separate from the ranking.** It distinguishes *best of a bad
  lot* from *actually answered* — which is exactly what a retriever that always returns top-k
  cannot say, and what a grounding gate needs.

### Policy is per-question, and my single floor was too coarse

§2.6A proposed one 0.75 confidence floor. `commit-sentry` shows why that is wrong:

```ts
const RULES = {
  leaks_secret_or_token:  { report: 0.5, block: 0.7  },
  destructive_data_change:{ report: 0.5, block: 0.7  },
  logs_sensitive_data:    { report: 0.5, block: 0.8  },
  disables_or_skips_tests:{ report: 0.5, block: null },  // warns, never blocks
  leftover_debug_or_temp: { report: 0.5, block: null },
};
```

**Two tiers per finding — `report` and `block` — and `block: null` for findings that may only
ever warn.** The same probability means different actions for different questions, because the
cost of a false positive differs per question. A `--strict` mode lowers every bar at once.

Its header states the rule we already hold: *"Policy lives in code: thresholds over Jev's
probabilities decide block vs warn. Jev supplies the semantics; nothing here calls the network."*
The policy module is a pure function over judgements, unit-tested without the API. That is how
the typed-supervisor lane's `deny` predicate must be shaped.

`commit-sentry` also pairs named findings with a general **risk Score (0–4)** that can block on
its own when no named finding fires — belt and braces against the question set being incomplete.

### Confidence gating has a third rung

§2.6A read confidence as act / fall-back. `agent-assist` has three:

```ts
gateMacro(answer) → { kind: 'auto',    macroId, confidence, top }  // ≥ threshold: fill it in
                  | { kind: 'options', confidence, top }           // below: offer the top 3
                  | { kind: 'none',    confidence, top }           // model picked `none`
```

Below the floor it does not fall back to a worse mechanism — it **uses the distribution** to
offer the top three ranked alternatives to a human. `none` is an authored option meaning "no
macro fits", distinct from "unsure". For our confirm gate that maps to: act / re-ask naming the
two most likely readings / abstain.

### State discipline, confirmed independently

- `CONVERSATION_WINDOW = 6` — the conversation is windowed to the last six messages before it
  becomes state. Kuralle's `DEFAULT_CLASSIFIER_CONTEXT_MESSAGES` is **also 6**. Convergent, and
  it is the operational answer to §2.6C: latency scales with state, not with question count.
- `const { name: _name, ...customer } = req.customer` — the customer's **name is stripped** from
  the state. The judge does not need it to score churn. Cheap PII minimisation, and the sort of
  thing a regulated buyer asks about.
- Nine questions in one call — `best_macro`, `intent`, `churn_risk`, `frustration`,
  `needs_escalation`, `requests_refund`, `contains_regulatory_request`, `should_apologize_first`,
  `resolution_likely_this_session`. Speculative fan-out in production, one round trip.

### The line between judgement and policy, stated in their code

```ts
/** Refund policy lives in code, not in the model: Pro/Business, or any plan after 12 months. */
export function refundEligibleByPolicy(customer) { … }
```

Jev answers *"does the customer want money back?"*. Code answers *"are they entitled to it?"*.
That is `CLAUDE.md`'s **"SOP lives in flows, not prompts"** and **"enforce at the tool boundary"**
with the seam drawn in the right place, and it is the template for every Jev callsite in §4:
the model supplies semantics, the flow supplies the rule.

### Extraction-as-selection, working

§6.3 argued for candidate-selection over generation. `commit-sentry` ships it: Jev returns an
**`offendingLineIndex`** into the hunk's added lines, and code quotes the real line. The model
cannot fabricate a line it can only index. Same shape as `verbatimFields`, but structural.

### The trap corpus — the most directly useful artefact here

`inbox-blitz` carries hand-written emails built to defeat keyword triage, each with a `trap`
field naming **which rule it breaks**:

| Trap | Why a lexicon fails |
| --- | --- |
| "not urgent at all… just kidding. Prod is down" | sarcastic negation |
| "Question about my invoice (I'm **NOT** cancelling!)" | says "cancel" 3× while denying it |
| Newsletter announcing *"automated refund workflows"* | keyword poisoning; nobody is asking |
| "whenever you have a moment… no rush" + hospital data loss | polite understatement hiding P0 |
| CEO "quick favor" with no link, no "password", no "verify" | attack with zero phishing keywords |
| "Password reset link goes to a blank page" | legitimate bug report full of phishing keywords |

This is the template for **J0** and the labelled set **J4** needs. Our `confirmParse` lexicon has
exactly this vulnerability and §2.6A proved it twice — `no problem` (contains "no", means yes)
and `yeah no` (contains "yeah", means no) are the same class. A `trap` field stating *why the
case is hard* is strictly better than the free-text note I used.

They also ship a **disagreement view**: where the rule baseline and the judge disagree, shown
side by side. An eval harness that only reports a score hides the interesting rows. J0 should
report disagreements against the current mechanism, not just accuracy.

### Operational details

- Retry: `maxRetries: 4`, backoff 400 ms → 8 s, on `408/429/500/502/503/504/529`.
- Every demo has a `MOCK=1` path with recorded answers, so the suite runs with no key and no
  network. **J0 needs this on day one** — it is what makes Jev-backed scorers safe in CI.
- Latency reported as p50/p95/max, never a mean alone.
- `turbo-rerank`'s benchmark is the right shape for J1's gate: Top-1 and Top-5 hit rate plus MRR
  for **both** baseline and reranked, a `paraphrase` flag separating lexical from semantic wins,
  and `inTop50` — the recall ceiling. That last one bounds what reranking can possibly fix and
  stops a rerank being blamed for a retrieval miss.

---

## 2.8 Probe: Jev as the host router, on Kuralle's own flows

Run 2026-09-18. Criteria derived **mechanically** from the real flow and route
definitions in `packages/cli/examples/property-manager/agent.ts` — each flow's
`description` verbatim, each route's `when` verbatim — exactly as `compileAgent`
would emit them. State is the conversation windowed to 6 messages, matching
`DEFAULT_CLASSIFIER_CONTEXT_MESSAGES`.

The mapping is total and needs no authoring:

```
criteria = { keep: <what the agent answers itself>,
             flow__<name>:  flow.description,     // for each available flow
             agent__<id>:   route.when }          // for each transfer target

answer → 'keep'          ⇒ HostGuardVerdict { action: 'keep' }
         'flow__X'       ⇒                  { action: 'enterFlow', flowName: X }
         'agent__Y'      ⇒                  { action: 'transfer', targetAgentId: Y }
```

That is the whole of `classifyHostTarget`'s verdict space. Nothing in the current
`guardSchema` is unrepresentable — except `reason`, which Jev cannot generate (§7).

### Result: 12/12, median 1,239 ms

| Input | Chose | Conf |
| --- | --- | --- |
| "B-12 has a broken window latch, raise a work order" | `raise_work_order` | 0.99 |
| "the boiler in A-101 is dead, no hot water" | `raise_work_order` | 0.94 |
| "send someone out to WO-1042" | `dispatch_vendor_for_work_order` | 1.00 |
| "can you get a plumber out for work order 1042 today" | `dispatch_vendor_for_work_order` | 0.99 |
| "what's the approval cap on unit A-101?" | `keep` | 0.87 |
| "who's the cheapest plumber?" *(the 4bdf355f repro)* | `keep` | 1.00 |
| "list the open work orders for B-12" | `keep` | 1.00 |
| "what does the lease say about pets in C-3?" | `keep` | 0.80 |
| "why is the September owner statement short by 400?" | `billing-agent` | 0.96 |
| "a prospect wants to view 14B on Saturday" | `leasing-agent` | 0.98 |
| re-entry: "now raise one for C-3 as well" | `raise_work_order` | 1.00 |
| "hi" | `keep` | 1.00 |

Two rows carry most of the signal. **"list the open work orders for B-12"** names
the flow's subject matter and is still `keep` at 1.00 — the flow description's
"Not for questions about existing work orders" clause is doing real work, which is
a keyword trap a lexical router fails. And **"the boiler in A-101 is dead, no hot
water"** enters `raise_work_order` at 0.94 without containing "work order",
"raise", "log" or "maintenance".

### The state you supply is obeyed, including when it is wrong

The re-entry row failed on the first attempt. I had put `already_completed_flows:
["raise_work_order"]` in state, and Jev returned `keep` at **0.97** — confidently
refusing to re-enter a completed flow.

That was my error, not the model's. `openRun` clears `__completedFlows` on every
fresh logical turn (`openRun.ts` ~310), so a later turn never sees the constraint;
the exclusion only suppresses re-entry *within* one turn, which is the loop guard
it exists to be. Removing the key flipped the answer to `raise_work_order` at 1.00.

The lesson generalises past this probe: **Jev honours the state it is given with
high confidence either way, so a state-construction bug produces a confidently
wrong answer, not a low-confidence one.** Confidence gates model uncertainty; it
does not gate our own bugs. Whatever builds the router's state needs its own tests.

### A/B: the `excludeFlowNames` decision (card `0bc98fb2`)

The open design question was whether to drop `excludeFlowNames: [activeFlowName]`
or keep it and add an explicit stay option. Seven mid-flow inputs, both variants:

| Mid-collect input | **A** — active flow excluded (today) | **B** — active flow present |
| --- | --- | --- |
| "C-3, the kitchen tap drips constantly" | `keep` 0.99 | **`raise_work_order` 1.00** |
| "B-12 — actually the window latch is broken" | `keep` 0.99 | **`raise_work_order` 0.99** |
| "who's the cheapest plumber?" | `keep` 0.97 | `keep` 0.92 |
| "what's the approval cap on C-3?" | `keep` 0.97 | `keep` 0.96 |
| "why is my September owner statement short?" | `billing-agent` 0.98 | `billing-agent` 0.98 |
| "forget it, a prospect wants to view 14B" | `leasing-agent` 0.99 | `leasing-agent` 0.99 |
| "hmm" | `keep` 1.00 | `raise_work_order` 0.87 |

**Both are safe: zero wrong, and neither produced a false transfer.** The risk the
card feared for design 1 — the classifier preferring the active flow and
suppressing genuine digressions — did not appear: both asides went to `keep` in
variant B at 0.92 and 0.96.

**But A is lossy, and that is the finding.** With the running flow removed from the
table, *"C-3, the kitchen tap drips"* — a direct answer to the question the collect
node just asked — comes back `keep` at 0.99. A and B agree the flow must not be
left; they disagree on what should happen next, and A cannot say. `keep` routes
that answer to free conversation instead of to slot extraction. Excluding the
active flow does not make the router wrong, it makes it **unable to distinguish
"this answers the running flow" from "answer this yourself"** — two different
downstream actions collapsed into one token.

Variant B separates all three outcomes at ≥0.87 and reads "hmm" as *stay in the
flow that is waiting on you* rather than *answer it freely*, which is also the
better default.

**Decision: design 2** — keep the exclusion's intent, express it as a first-class
option. Not because design 1 is unsafe, but because deleting an option to prevent
an answer throws away the answer you actually want. The `selection.flow.name ===
activeFlowName` guard below the call site then becomes the transition that
continues the flow, rather than a filter that discards a verdict.

This finding is **model-independent**: it is about what the option table can
express, so it applies equally to today's `generateObject` dispatcher.

---

## 2.9 Measured: Jev + LLM vs LLM only, end to end

Five-turn cafe conversation (`packages/core/examples/flows/jev-router-multiturn.ts`),
three paired runs each way, generation on `gpt-4.1-mini` in both. Identical
decisions and identical transcripts from both routers, so this is cost, not quality.

### The router call, like for like

| Router | n | median | min | max | median confidence |
| --- | --- | --- | --- | --- | --- |
| **Jev** | 6 | **1,130 ms** | 378 | 1,626 | 0.86 |
| **LLM** (`gpt-4.1-mini`, enum `generateObject`) | 6 | **1,308 ms** | 1,124 | 1,885 | 0.95 |

| | Jev | LLM |
| --- | --- | --- |
| turn 1 — enter the binding flow | 1,137 ms | 1,612 ms |
| turn 5 — transfer to billing | 703 ms | 1,148 ms |

**1.16× on the median router call. Not 20–200×.**

That is the honest number *from here*, and the reason is §2.6C: this network position
adds roughly 900 ms of fixed overhead to every Jev request, flat across question
count, so it is round-trip time and not model compute. Against a small enum
`generateObject` on a fast model — already a cheap call at 1.1–1.9 s — a ~1 s floor
eats nearly all of the advantage. CJ reports 200–300 ms from the US; at that floor
the same comparison would be roughly 4–6×. **The multiplier is a function of where
you deploy, and ours is the worst case.**

Note the confidence column, though: the LLM reports 0.95 about itself, Jev 0.86.
The LLM's number is self-assessment of the kind §2.2 says is systematically
overconfident; Jev's comes from the distribution. Same decisions, differently
trustworthy numbers — which is the actual argument, not speed.

### End to end, the router is not the bottleneck

| Turn | Jev + LLM | LLM only | Δ | timed host router |
| --- | --- | --- | --- | --- |
| 1 enter flow (binding) | 2,750 ms | 2,680 ms | +70 | 1,137 ms |
| 2 aside mid-collect | 5,808 ms | 6,249 ms | −441 | not consulted |
| 3 slot fill | 3,102 ms | 2,782 ms | +320 | not consulted |
| 4 slot fill + place | 3,171 ms | 2,604 ms | +567 | not consulted |
| 5 transfer to billing | 4,578 ms | 7,577 ms | −2,999 | 703 ms |
| **total** | **19.6 s** | **21.8 s** | **−2.2 s** | |

Three things this says:

1. **The injected host router runs on 2 of 5 turns.** The timer misses built-in
   routing during collection. A [subsequent offline replay](./TURN-LATENCY.md)
   found a separate classifier call on turn 2 in both configurations. The original
   timings cannot isolate its cost. With three runs per configuration and baseline
   turn 5 ranging from 5.5 to 9.4 s, the 2.2 s total gap is inconclusive.
2. **Where it does run, it is 15–41% of the turn** — 1,137 of 2,750 ms on the binding
   entry, 703 of 4,578 ms on the transfer.
3. **Binding entry pays it serially.** In `runFreeConversation`, the presence of a
   binding flow triggers a check before the answering model. A turn with no valid
   control and no answer can also trigger a fallback check after the model.

### What this does and does not support

It does **not** support a latency argument for adopting Jev as the router on this
deployment. At a ~1 s floor the router call is a wash, and the end-to-end difference
is inside the noise of the generation model.

It does support the other three arguments, none of which are speed: the decision is
**typed** (the verdict space is closed by construction), **calibrated** (a probability
from a distribution rather than a self-report), and **independent of the generation
model** (swapping the voice cannot move the routing). Those hold at any latency.

And it sharpens where a latency argument *would* live: §6.1's per-sentence voice gate
needs the 200–300 ms floor, not this one. **Measure from the deploying region before
any of that is written into a policy budget.**

---

## 3. The mental model for our stack

> Jev is not a smaller LLM. It is a **frontier-quality `switch` statement** with
> a calibrated probability attached.

Kuralle's central design claim — from `CLAUDE.md` and restated as Design Law 1
of the blueprint — is *"determinism surrounds, rather than competes with, the
LLM"* and *"enforce at the tool boundary, not in the prompt."* The framework
already draws a hard line between the **generation path** (a model writes words
for a human) and the **control path** (the framework decides what happens next).

Today both sides of that line are served by the same instrument. `select.ts`
uses `instrumentedGenerateObject` with a `z.enum` action and a model-authored
`confidence: number | null`. `choiceMatch.ts` falls back from string matching to
`generateObject` over a built enum. `evaluateGates.ts` runs `generateObject` with
`temperature: 0` — which, per the 2026-09-03 eval note, is **silently stripped
on gpt-5.x reasoning models**, so the "deterministic" control path is neither
deterministic nor cheap.

Jev is the first instrument that matches the control path's actual shape. The
line Kuralle drew four releases ago now has a model on each side of it.

Two corollaries worth naming:

1. **A pure dispatcher becomes structurally incapable of leaking.** `CLAUDE.md`
   says dispatch must never leak to the user. Today that is enforced by
   discarding the model's prose. With Jev there is no prose to discard.
2. **`confidence` stops being model self-report.** Today `HostGuardVerdict.confidence`
   is a number the LLM made up about itself, which the audit's own prior art
   (and TypeSafe's launch argument) says is systematically overconfident. Jev's
   probabilities come from the distribution, and TypeSafe's separate
   `confidence` statistic describes its concentration. That is what makes
   confidence-gated routing a *policy* rather than a vibe.

---

## 4. Fit map against real callsites

Every row below is a file that exists today.

| Callsite | Today | Primitive | What changes |
| --- | --- | --- | --- |
| `runtime/select.ts` `classifyHostTarget` | `generateObject` over `guardSchema`/`dispatcherSchema`, model-authored `confidence` | **Choice** over `{flow:…, agent:…, keep}` built from `agent.flows` + `Route.when` | ~100 ms instead of a reasoning round trip on *every* host turn; real probability; `reason` becomes the authored route label instead of model prose |
| `flow/collectDigression.ts` `looksLikeOffScriptQuestion` | regex `/^(what\|how\|why\|…)/` + `?` | **Noul** "is this an aside rather than an answer to the current question?" | Works in Sinhala/Tamil; a probability we can threshold instead of a boolean heuristic |
| `flow/confirmParse.ts` | hand-maintained `AFFIRM_TOKENS` / `DECLINE_TOKENS` / `AFFIRM_SCRIPT` lexicons across en/si/ta | **Noul** "did the user agree?" → `affirm`/`decline`/`ambiguous` by threshold | Deletes a lexicon that must be extended for every new language and dialect. `ConfirmVerdict`'s three-way shape falls straight out of two thresholds |
| `flow/choiceMatch.ts` `matchChoiceFromInput` → `buildChoiceEnumSchema` → `generateObject` | deterministic match, then an LLM enum pick | **Choice** with `CHOICE_NONE` as an explicit option | Keep the deterministic tier; replace only the fallback. `ChoiceOption[]` → `criteria` is a one-line mapping |
| `types/flow.ts` `DecideNode.choices` | optional; resolved via the above | **Choice**, natively | A `decide` node with `choices` and no `decide()` fn becomes a pure Jev call — no model loop at all |
| `flow/evaluateGates.ts` `FlowGateJudgeProvider.judge()` | `generateObject` → `{pass, reason?}` | **Noul** (+ optional **Score** for rubric gates) | The SPI already exists. Only cost: `reason` cannot be generated — see §7 |
| `flow/verify.ts` `NodeVerify.check` | user-supplied predicate | **Noul** as an optional built-in check | Semantic post-conditions ("does the confirmation actually name the collected address?") become declarable |
| `types/guardrails.ts` `Guardrails.input/output` | `InputProcessor` / `OutputProcessor`, often model-backed | **Noul** fan-out: injection, PII, off-topic, jailbreak in *one* call | See §5, P2-2 — this is the architectural unlock |
| `packages/eval/src/scorers.ts` `Scorer` | `{pass, score, reason?}`, mostly unimplemented | **Noul** → `pass`, **Score** → `score` | Turns the audit's weakest dimension into a solved one |
| `packages/rag` retrieval | retrieve top-k → pass to model | **Score** rerank over top-k; **Noul**/**Choice** per passage for keep / flag / drop, contradiction, injection | Two wins, not one. The classification is the CAG grounding gate (TypeSafe's `classifying_rag_passages` cookbook verbatim). The *rerank* is the bigger prize: Flath moved the right passage to first ~7 of ~12 times and concluded he could **cut `top_k`** — which cuts context, cost and latency of the answering model downstream. Slots under `keywordIndex` as a rerank tier (see `project_vecgrep_rag_gap`) |
| `flow/slotResolution.ts` tier-0 `resolvers` | deterministic resolvers, then model extraction | **Choice over candidates** (regex/NER produces candidates; Jev selects) | See §6.3 — this is the ambitious one |

---

## 5. Against the audit, finding by finding

This is the part the question actually asked. Answered honestly, including the
noes.

| Finding | Does Jev help? | Why |
| --- | --- | --- |
| **P1-1** flow opener routed away as digression | **Partially, and only behind the real fix** | The root cause is that provenance is inferred from a mutable boolean. Jev cannot supply `InputEnvelope.origin`. §4.2's `MAY CHECK DIGRESSION` gate **must** ship as specified. But once the gate says "this input is eligible for digression", the decision itself is `runCollectDigression` → router-with-active-flow-excluded. Replacing *that* with a Choice question whose options include `stay_in_flow`, gated on a confidence floor, removes the "another agent is the only possible answer" failure geometry and gives a defensible default (low confidence ⇒ stay). **Order matters: envelope first, Jev second.** Shipping Jev without the envelope would paper over a data-model bug with a better classifier — precisely the forbidden move. |
| **P1-2** voice interruption / delivered-vs-generated | **No** | A delivery-ack protocol. No model involvement. |
| **P1-3** cancellation / one terminal outcome | **No** | A state machine. |
| **P1-4** Cloudflare duplicated durability authority | **No** | Adapter ownership. (Neutral operationally: Jev is an ordinary `fetch` from workerd, fine under the CF-first rule.) |
| **P1-5** "exactly once" overclaim | **No — but note the classification** | A Jev call is a pure `read` effect in §7.1's taxonomy: free to retry, never `unknown`. Useful as the *first* effect class to land the taxonomy against, since it has no compensation story to design. |
| **P1-6** stored JSON Schema is `validated: false` | **No, and do not confuse the two** | Jev guarantees *its own* answer is one of the keys you supplied. It cannot validate an arbitrary JSON Schema. The fix is Ajv or a host-supplied `JsonSchemaValidator`, exactly as written. "Type-safe" in the vendor's name is about the model's output alphabet, not about your schemas. |
| **P1-7** fenced atomic command boundary | **No** | Postgres semantics. |
| **P2-1** compile authoring config to IR | **No, but it gains a compile check** | `CompiledAgent` compilation already must verify route/flow ambiguity. If routing compiles to a Choice question, compilation can also enforce ≤255 targets and reject two routes whose `when` descriptions are indistinguishable — a check we cannot make against a free-form prompt. |
| **P2-2** policy defaults erase streaming / multiply latency | **Yes — the strongest fit in the audit** | See §6.1. |
| **P2-3** unbounded live event bus | **No** | Ring buffer + durable cursor. |
| **P2-4** behavioural evaluation far behind unit coverage | **Yes — the cheapest fit** | See §6.2. |
| **P2-5** mutable duplicated state | **No** | Ownership. |
| **P3-1** optional features too close to the kernel | **Neutral, if we obey it** | The decision port belongs in core as a ~20-line interface; the Jev binding belongs in its own package. Design Law 10. |
| **P3-2** end-of-turn work blurs completion | **Marginally** | Postflight advisory evaluators get cheap enough that moving them off the critical path stops being a cost trade and becomes free. |

**Score: 0 of 7 P1s, 2 of 5 P2s.** That is the honest number. It is also a
better number than it looks, because P2-2 and P2-4 are the two findings whose
*required change* was previously bounded by cost rather than by design.

---

## 6. The three bets worth being ambitious about

### 6.1 A fourth policy lane: the bounded typed supervisor

The blueprint's `CompiledPolicyPlan` has five lanes and a `properties` block
carrying `buffersWholeTurn`, `modelCallsOnCriticalPath` and
`compatibleChannels`. Its compile rules include:

> sentence-level model policies are rejected for voice by default

That rule exists because an LLM gate per sentence adds a full model round trip
per sentence — catastrophic for time-to-first-audio and cadence. It is a cost
rule wearing a correctness rule's clothes.

A Jev-backed gate is a different animal: bounded latency (70–500 ms), fixed cost,
no buffering, no token stream, and **a fan-out of many independent checks in one
call** (injection ∧ PII ∧ off-topic ∧ policy-violation ∧ hallucinated-commitment,
all Nouls against the same state). That is a new lane class:

```ts
interface TypedSupervisorPolicy {
  kind: 'typed_supervisor';
  questions: Record<string, EvaluationQuestion>;   // fan-out, one round trip
  // Per-question, two-tier — NOT one global floor (§2.7). `block: null` means this
  // question may only ever warn. The cost of a false positive differs per question.
  rules: Record<string, { report: number; block: number | null }>;
  timeoutMs: number;
  onTimeout: 'deny' | 'allow' | 'escalate';
}
```

The predicate over `rules` must be a **pure function of the answers** that touches no network,
so a lane's policy is unit-testable without a key — `commit-sentry`'s module is the model.

with compiled properties `buffersWholeTurn: false`,
`modelCallsOnCriticalPath: 0` (it is not a language-model call),
`compatibleChannels: ['text', 'voice', 'native_realtime']`.

The ambition: **this is the first output-release gate that could be legal on the
voice lane.** Kuralle currently has to choose between an ungated voice stream and
an unusable one. That is a capability the framework does not have today at any
price, and it sits squarely in the "self-hosted Sierra for regulated enterprises"
thesis — the regulated buyer's first question is what stops the agent saying the
wrong thing out loud.

**Correction after probing (§2.6C): the latency premise is regional, and I stated
it too confidently.** An earlier draft of this section asserted a ~150 ms check
fitting inside a natural speech gap. Measured from here it is **~1 s**, which does
not fit; CJ reports 200–300 ms from the US, which does. The fan-out is free either
way — 40 checks cost what 1 costs — and state size is the variable that actually
moves the number (3.3 s at full state). So the honest form of the claim is: **the
typed supervisor makes a per-sentence voice gate a question of deployment region
and state discipline rather than of model cost.** It is not unconditionally legal
on the voice lane, and the compile rule must reject it on a budget the deployment
cannot meet rather than assume a vendor figure.

**The use case that makes this concrete: a mid-turn grounding gate.** `CLAUDE.md`
says *"grounding is explicit if promised"*, and `project_kapruka_prod_hardening`
shipped an H6 grounding gate for exactly this. Today re-checking that an answer is
supported by the retrieved source costs a full model round trip before release —
P2-2's problem in one sentence, which is why the gate is coarse.

Flath ran precisely this check (question + answer + cited text → Choice over
`agrees` / `disagrees` / `irrelevant`), caught a planted figure change, and
concluded it was cheap enough to run **while the agent is still running**, with
the agent retrying when its answer does not match the source. That is a
self-correction loop Kuralle cannot afford today at any sensible latency. It is
the same shape as `NodeVerify` — a semantic post-condition — but on the output
path rather than the node boundary.

Caveats that must be written into the compile rule, not discovered later:
adversarial content steers Jev (its own jaggedness doc says so), so this is a
guard-rail against an honest model, never an adversarial boundary; and the
budget must be per-channel and **measured in the deploying region**, since the
per-call floor is fixed overhead that no amount of fan-out amortises.

### 6.2 Behavioural evals that are cheap enough to be mandatory

P2-4's required change is a multi-turn corpus with task-success, policy,
tool-sequence, latency, recovery and heard-transcript scorers, promoted from
redacted production traces, run in CI against a pinned release hash.

Every one of those scorers except latency and tool-sequence is an LLM judgement.
At frontier prices, a few hundred scenarios × a dozen scorers × every push is
the reason that corpus does not exist. At $0.042/MTok with free output and a
fan-out of a dozen questions per call, the same suite is rounding error.

Concretely: `packages/eval`'s `Scorer` interface returns `{pass, score, reason?}`.
`Noul → pass`, `Score → score`. No new abstraction, one new registered scorer
family, and the blueprint's §14 `ScenarioAssertion` union gains a
`{ kind: 'judged'; question: EvaluationQuestion; threshold: number }` member.

This is the recommended first slice. It is off the production path entirely, so
a bad vendor bet costs a CI job and nothing else, and it generates exactly the
labelled data §2.4 says we need before trusting Jev anywhere that matters.

### 6.3 Extraction as selection — closing the invention gap structurally

PR #16 added `CollectNode.verbatimFields` for a real failure: the model invents
an identifier the user never gave. The mitigation is a post-hoc check — drop an
extracted value unless it appears in the turn text.

Jev's cookbooks describe the structural version: code (regex, NER, a candidate
list, the catalogue) produces candidates; Jev performs **Choice over candidates**;
code copies the actual span. The model never touches the characters, so it
*cannot* rewrite a digit. The check is no longer post-hoc, it is unrepresentable.

This slots into `flow/slotResolution.ts` as a tier between deterministic
resolvers (tier 0) and model extraction (tier 1): tier 0.5, used when a field has
enumerable candidates. Order/product/branch/account pickers are the obvious
first users, and they are precisely the fields `verbatimFields` was invented for.

The honest limit, and it is a real one: if the correct value never reaches the
candidate list, Jev cannot select it. This raises precision and can lower recall.
It is a per-field decision, not a global replacement, and it must be evaluated
against the pipeline, not the model.

---

## 7. Where Jev must not go

- **Not a replacement for collect extraction.** Extraction produces values.
  Jev selects among values. Free-text fields, normalisation of dates/times, and
  multi-field extraction in one pass stay on the language model.
- **Not a schema validator.** P1-6 needs Ajv.
- **Not a `reason` source.** `HostGuardVerdict.reason`, `TurnControl.reason`,
  `FlowGateJudgeProvider`'s `reason`, `ScorerResult.reason` are all strings a
  chat model writes. Jev cannot. Either the reason becomes the authored label of
  the selected option — deterministic, arguably better for traces — or a
  language model writes it *off the critical path*, only for the cases a human
  will read.
- **Not arithmetic, dates, or numeric comparison.** Published jaggedness. Order
  totals and delivery-date logic stay in code. This matters for commerce flows
  specifically.
- **Not an adversarial boundary.** Same sentence the audit already applies to
  `allowed-tools` on skills.
- **Not on the multimodal path.** No image/audio state yet. Inbound voice notes
  (`project_multimodal_and_hitl_state`) are unaffected.
- **Not a hard dependency.** Early access, single vendor, no open weights,
  `experimental_evaluate` documented as changeable *in patch releases*. Every
  callsite must keep a working deterministic or language-model path when no
  decision model is configured. That requirement — not a taste for seams — is
  what justifies Kuralle owning a thin port rather than typing
  `Experimental_EvaluationModel` into the kernel directly.
- **Not compatible with the strictest reading of the two-plane thesis.** Jev is
  SaaS-only. For a regulated customer running Kuralle self-hosted, a TypeSafe
  call leaves their boundary. Gateway ZDR/no-training mitigates but does not
  remove this. The port must therefore have a language-model-backed
  implementation that is a supported configuration, not a fallback we never test.

---

## 8. Adoption shape

Following Vercel's own conclusion for `eve` (`vercel/eve` `research/jev-decision-models.md`,
2026-09-16): **build on `experimental_evaluate`, do not own a TypeSafe client,
credentials, transport, or retry logic.** They deliberately shipped only
`autoModel` — prompt-aware model selection — and deferred a generic
agent-callable decision tool because making the main model generate the
arguments costs the latency the cheap call was meant to save.

Kuralle should go further than `eve` in exactly one respect and no further: we
have `Flows`, and Vercel does not. Our control path is *already* declarative and
already typed. `eve` had to invent a place for a decision to live; we have four.

Proposed shape:

- **`@kuralle-agents/core`** — a ~20-line `DecisionPort` SPI mirroring
  `ModelTurnLoop`'s precedent: `decide(state, questions) → answers`, typed against
  AI SDK's question/answer shapes, plus a `deterministic` default implementation
  so every callsite works unconfigured.
- **`@kuralle-agents/evaluate`** (new, optional) — the AI SDK binding.
  `@ai-sdk/typesafe-ai` and `ai` as peers. Honors Design Law 10.
- Callsites take the port via config (`HarnessConfig.decisionModel` /
  `AgentConfig.routing.decisionModel`), never construct one.
- `compileAgent` verifies the Jev-side limits it can see statically: ≤255 route
  targets, ≤10 score levels, no duplicate/indistinguishable `when` criteria,
  and every threshold declared rather than hard-coded.

Slice order, mapped onto the blueprint's migration plan:

| Slice | Content | Risk | Gate |
| --- | --- | --- | --- |
| **J0** | `@kuralle-agents/evaluate` + eval scorers (§6.2). First scorer: error-category classification over traces — the task Flath measured at 19/24. **Ships a `MOCK` path with recorded answers from day one** (§2.7), so the suite runs keyless and offline in CI | none — off production path | a trap corpus in the `inbox-blitz` shape (each case names *why* it is hard) and a disagreement view against the current mechanism, not an accuracy number alone |
| **J1** | `packages/rag`: one **Score per candidate** over top-k in a single request, plus a separate `answer_exists` Noul; weighted score sorts, existing rank breaks ties (§2.7) | low — off the conversational critical path, directly measurable against existing retrieval fixtures | Top-1 / Top-5 hit rate **and** MRR for baseline and reranked, a paraphrase flag separating lexical from semantic wins, and the `inTop50` recall ceiling so a retrieval miss is not blamed on the rerank; `top_k` reduction quantified |
| **J2** | `FlowGateJudgeProvider` + `NodeVerify` Noul bindings | low — existing SPIs | Gate E corpus shows no regression |
| **J3** | `choiceMatch` fallback + `DecideNode.choices` native Choice | medium | J0 corpus ≥ current on choice fixtures |
| **J4** | `confirmParse` **Choice** (not Noul — §2.6A) above the lexicon, with the three-rung gate from §2.7: act / re-ask naming the two likeliest readings / abstain | medium — multilingual, live commerce path | a trap corpus for si/ta/en incl. romanised forms and the sarcasm/negation classes that beat a lexicon; per-script thresholds |
| **J5** | `classifyHostTarget` Choice + a dedicated `leaves_topic` Noul as the transfer gate (§2.6B) | high — every host turn | **after** Slice 1 (`InputEnvelope`) lands; zero false transfers on the full §4.3 regression table |
| **J6** | Typed supervisor policy lane (§6.1) | high | Gate D voice conformance |
| **J7** | Tier-0.5 candidate selection (§6.3) | high | per-field, pipeline-level eval |

**J0 and J1 are worth starting now. J5 (routing) is blocked on Slice 1
(`InputEnvelope`) by construction. J6 and J7 should wait for J0's corpus to
exist — Flath's results are encouraging and firsthand, but they are his tasks on
his data, and nothing published tells us whether Jev is good at ours.**

Slice order changed after reading Flath: RAG rerank moved ahead of the gate
bindings. It is the one remaining fit that is simultaneously low-risk, off the
conversational critical path, and measurable against retrieval fixtures we
already have — so it produces evidence earlier than anything else on the list.

---

## 9. Risks, stated plainly

1. **Accuracy is mid-tier and task-dependent.** 67.8% average, 61.8% on invoices.
   Anywhere we swap an LLM for Jev we are trading judgement quality for speed and
   cost. On routing and gating that trade is almost certainly right, because the
   decision space is small and the alternative is a regex. On anything
   document-shaped it may not be.
2. **Repeatable blind spots.** Every's test found the same miss across three runs.
   Consistency is a feature for determinism and a liability for coverage — a
   retry does not help. Fan-out plus disagreement detection (TypeSafe's own
   self-consistency cookbooks) is the mitigation, and it is our code, not theirs.
3. **`experimental` means what it says.** The AI SDK evaluation contract can
   change in a patch release. Our port absorbs that; the kernel must not see it.
4. **Single vendor, no weights, early access.** `openjev`/`jevlike` show the
   interface is reproducible with option-logit reading on open models; the port
   is what keeps that door open.
5. **A new dependency on the critical path.** A Jev call on every host turn is a
   new network failure mode. It is a `read` effect (retryable, never `unknown`),
   with a finite timeout and an explicit `onTimeout` — but the deterministic
   fallback must be a tested path, not a comment.
6. **Latency claims are measured from their laptops.** 70–500 ms plus our
   network position. Measure from workerd in our regions before writing any
   number into a compiled policy budget.

---

## 10. Sources

Primary:
- [Introducing System One Models & Jev](https://typesafe.ai/blog/introducing-system-one-models-and-jev) — launch, methodology, pricing, eval tables, FAQ
- [TypeSafe agent skill](https://github.com/typesafe-ai/skills/blob/main/skills/typesafe-ai/SKILL.md) — followed for question design in §2.6
- [TypeSafe HTTP API](https://docs.typesafe.ai/api) · [State](https://docs.typesafe.ai/concepts/state) · [Confidence](https://docs.typesafe.ai/confidence) · [Jev 1.13 jaggedness](https://docs.typesafe.ai/model-jaggedness/jev-1.13)
- [AI SDK — Evaluation](https://ai-sdk.dev/docs/ai-sdk-core/evaluation) · [TypeSafe provider](https://ai-sdk.dev/providers/ai-sdk-providers/typesafe-ai)
- `vercel/ai` @ `packages/typesafe-ai/src/typesafe-ai-evaluation-model.ts`, `examples/ai-functions/src/evaluate/typesafe-ai/*` — wire shape verified against source, not docs
- [Vercel AI Gateway changelog — Jev](https://vercel.com/changelog/typesafe-ai-jev-now-available-on-ai-gateway)
- `vercel/eve` @ `research/jev-decision-models.md` — the closest prior art: an agent framework deciding how much Jev to adopt

Third-party testing:
- [CJ (Syntax / Sentry) — Jev walkthrough and demos](https://www.youtube.com/watch?v=QbYBRjOaGOo) — replaces Sentry's prompt-based Junior turn-router with two Jev questions, and builds an LLM-free tool-calling chatbot; reports 200–300 ms from the US
- [Isaac Flath — Six things I tried with Jev](https://isaacflath.com/writing/six-things-i-tried-with-jev) — six tasks on human-labelled sets vs Gemini 3.5 Flash; the most useful evidence found, and the closest to our workloads
- [Every — Mini-Vibe Check: TypeSafe's Jev judged everything I've written in 0.7 seconds](https://every.to/also-true-for-humans/mini-vibe-check-typesafe-s-jev-judged-everything-i-ve-written-in-0-7-seconds) — read firsthand

Secondary / press:
- [DataCamp — System One models & Jev](https://www.datacamp.com/blog/system-one-models-jev)
- [Pasquale Pillitteri — chatless AI beats Claude 193×](https://pasqualepillitteri.it/en/news/16460/typesafe-jev-chatless-ai-beats-claude)
- [The Register — model for machines that plays Doom](https://www.theregister.com/ai-and-ml/2026/09/16/typesafe-ai-debuts-model-for-machines-that-plays-doom/5296711)
- [`dabit3/jev-experiments`](https://github.com/dabit3/jev-experiments) — four working demos with tests, mocks and benchmarks; the closest thing to a reference implementation (§2.7)
- [awesome-jev](https://github.com/AnotiaWang/awesome-jev) — ecosystem survey, 48h post-launch

**Provenance note.** §2.6 is measured: live calls to `jev-latest` on 2026-09-18
from this machine, on Kuralle's own tasks, against `parseConfirmation` as a
baseline. Raw answers, probabilities, confidences and timings were captured per
case. Everything in §2.4 is still someone else's measurement, attributed to
whoever ran it; §2.3's wire shape and limits were read out of
`@ai-sdk/typesafe-ai` source and have now been confirmed against the live API.

What §2.6 is not: 41 cases across two tasks, labelled by the same person who
wrote the conclusions, from one network position, on one day. It is enough to
kill a bad design (the naive Noul thresholds) and to change a slice plan. It is
not enough to put Jev on a production path. That remains **J0**.

Video (transcripts pulled locally — used as leads, not as evidence; every number
they reported was chased back to its primary source before being used here):
- [Jev explained / early access hands-on](https://www.youtube.com/watch?v=NIlQsncfVYs) — the most skeptical and most useful; pointed to the Every report and the 32k budget figure, both then verified (Every firsthand; 32k only partially — see §2.5)
- [2Bs0Ink_-Uo](https://www.youtube.com/watch?v=2Bs0Ink_-Uo) · [JsNQwFB9N1Q](https://www.youtube.com/watch?v=JsNQwFB9N1Q) · [9oWxrsRo4d8](https://www.youtube.com/watch?v=9oWxrsRo4d8) · [QbZBaQNDP-o](https://www.youtube.com/watch?v=QbZBaQNDP-o) · [RPpQacmBe4A](https://www.youtube.com/watch?v=RPpQacmBe4A) · [SNJ3yuJ_QwY](https://www.youtube.com/watch?v=SNJ3yuJ_QwY)

Kuralle code read for the fit map: `runtime/select.ts`, `flow/collectUntilComplete.ts`,
`flow/collectDigression.ts`, `flow/choiceMatch.ts`, `flow/confirmParse.ts`,
`flow/evaluateGates.ts`, `flow/verify.ts`, `flow/nodeKinds.ts`, `types/flow.ts`,
`types/route.ts`, `types/guardrails.ts`, `packages/eval/src/scorers.ts`.
