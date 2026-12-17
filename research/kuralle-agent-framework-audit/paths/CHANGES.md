# What changed on the turn path

**Chat spent 54.57 ms less per turn when session access was slow.** Removing redundant session reads and writing the opening checkpoint once brought median completion from 88.36 to 33.79 ms (2.62×). With a fast store, the largest gains came from skipping whole model calls. Tool search still needed two requests and its latency barely moved. The results do not establish a tenfold speedup or predict production latency.

[Interactive traces](../../../runs/agent-paths/traces.html) · [400 paired samples](./data/paired.jsonl.gz) · [Replay](./compare.mjs) · [Earlier live measurements](./README.md)

## Where time went

The comparison uses Bun 1.3.10, AI SDK 7.0.74, baseline `e10be21` and runtime `549be89`. Each case has 20 measured pairs in alternating order, following one excluded warmup per revision. Columns show independent medians before → after. First text means first nonblank delta. Total includes draining events and awaiting the turn. Reads and writes count session operations only. Model calls count scripted requests through turn completion.

**Delayed storage.** Each session read or write waits on a 2 ms timer. The provider and local tools have no added delay. The SQL case uses a separate local SQLite run journal. Its SQL statements are outside the session counts.

| Case | First text, ms | Total, ms | Calls | Reads | Writes |
|---|---:|---:|---:|---:|---:|
| Chat | 63.68 → 19.40 | 88.36 → 33.79 | 1 → 1 | 21 → 5 | 13 → 7 |
| Lookup | 87.97 → 31.78 | 113.09 → 46.11 | 2 → 2 | 25 → 5 | 17 → 11 |
| Direct reply | 38.19 → 15.88 | 64.39 → 28.58 | 0 → 0 | 16 → 4 | 9 → 7 |
| Direct action | 67.12 → 29.84 | 93.13 → 42.73 | 0 → 0 | 22 → 4 | 14 → 12 |
| SQL lookup | 24.70 → 14.23 | 34.82 → 20.71 | 2 → 2 | 7 → 3 | 4 → 3 |

**Paced responses.** Each provider request waits 10 ms, each stream interval 1 ms and each fixture lookup 5 ms. The session store has no added delay.

| Case | First text, ms | Total, ms | Calls | Reads | Writes |
|---|---:|---:|---:|---:|---:|
| Single destination | 27.71 → 15.21 | 32.75 → 19.54 | 2 → 1 | 24 → 5 | 16 → 9 |
| Binding transfer | 44.29 → 27.71 | 49.76 → 32.33 | 3 → 2 | 29 → 5 | 21 → 10 |
| Partial collection | 35.36 → 17.26 | 35.77 → 17.44 | 2 → 1 | 21 → 4 | 14 → 12 |
| Automatic retrieval | 21.59 → 21.44 | 26.34 → 25.91 | 1 → 1 | 21 → 5 | 13 → 7 |
| Search tool | 37.41 → 37.54 | 42.90 → 42.11 | 2 → 2 | 25 → 5 | 17 → 11 |

In the five-turn café baseline, the runtime skipped a classification during a side question, a second extraction step after a valid partial submission and a redundant transfer decision. Requests fell from 14 to 11 and session operations from 207 to 83. The full conversation took 196.76 → 159.04 ms at the median. These were separate batches of ten scripted conversations with a 10 ms provider timer. See the [original events](./data/scripted-cafe-before.txt) and [new events](./data/scripted-cafe-after.txt). The café is a simulation without an order backend. No new live provider calls went into this comparison.

## Design choices

- **Persist related state together.** [Architecture Patterns with Python, chapter 6](https://www.cosmicpython.com/book/chapter_06_uow.html) describes committing a unit of work explicitly. [LangGraph's execution loop](https://github.com/langchain-ai/langgraph/blob/main/libs/langgraph/langgraph/pregel/_loop.py) separates checkpoint scheduling from execution. Kuralle keeps effect boundaries durable. The embedded journal publishes the run, transcript, pending input and epoch cleanup in one version-checked session write. Separate journals publish the epoch before pruning. They cannot make an independent session store and journal transactional together.
- **Admit input before work starts.** The [OpenAI Agents SDK guardrail guide](https://github.com/openai/openai-agents-python/blob/main/docs/guardrails.md) compares blocking and parallel checks. Kuralle runs input checks before dispatch, including direct flows, and screens the receiving agent's filtered input. HTTP requests propagate cancellation. Messaging and Cloudflare delivery await turn completion.
- **Let the runtime decide when work is complete.** [Anthropic's workflow guidance](https://www.anthropic.com/research/building-effective-agents) informed the single-destination path. Custom classifiers still run. The [Vercel AI SDK tool-call stopping condition](https://github.com/vercel/ai/blob/main/content/docs/07-reference/01-ai-sdk-core/71-has-tool-call.mdx) inspired stopping extraction on a checked result. Both drivers allow repair for rejected or missing fields. A valid partial submission with explicit unknowns can return control to the flow.
- **Keep one prompt per role.** The shared renderer accepts strings, prompt objects and asynchronous functions with flow state. A free conversation sends its persona once. In the chat fixture, serialized prompt length fell from 589 to 459 characters. A wake with no history uses a temporary scheduled-event marker in the provider's user slot. The marker stays out of stored history.

## Coverage and compatibility

The final scripted sweep ran 90 cases × 20 observations each under both zero-delay and paced conditions. Only the deliberately empty agent reported no response surface. The [five original failures](./data/edges.jsonl) all [completed without errors](./data/edges-after.jsonl). Provider scripts test event order, call counts and behavior against fixtures. They cannot measure real language quality. Local negation handling is conservative and English-specific. A mixed correction may prompt for clarification, and the combined question path relies on a question mark.

Versioned stores can now return a committed session from `save`. A legacy implementation returning `Promise<void>` continues to work with a readback. A caller explicitly forwarding the old return type may need to await the result and discard it. Custom drivers that inspected `RunContext.inputProcessors` or `refinementPolicies` should configure the agent's `guardrails.input` and `refine` instead. The exported `runOnce` helper omits raw input from its trace. The normal runtime recorder can capture the admitted input.

## Replay

From the repository root, the following creates two disposable builds and uses no provider key. The comparison checks request counts, storage operations and scenario outcomes. It deliberately has no elapsed-time threshold.

```sh
d=research/kuralle-agent-framework-audit/paths
old=$(mktemp -d)
git archive e10be21 packages "$d" | tar -x -C "$old"
before=$(sh "$old/$d/prepare.sh")
after=$(sh "$d/prepare.sh")
bun "$after/compare.mjs" "$before" > "$after/paired.jsonl"
bun "$after/edges.mjs"
N=20 bun "$after/run.mjs" "$after/paced.jsonl"
MODEL_MS=0 TOOL_MS=0 CHUNK_MS=0 N=20 bun "$after/run.mjs" "$after/zero.jsonl"
PAIRS=10 MODEL_MS=10 bun "$after/../../../packages/core/examples/latency-bench/conversation.ts"
python3 "$d/report.py"
```

The last command rebuilds the offline viewer from the checked-in data. Select a before-and-after run set and filter by case. The remaining run sets and the original summary CSV refer to the historical audit.
