# Prior-art research and source ledger

**Research date:** 2026-09-16  
**Question:** What should Kuralle own—and what should it delegate—to become a production conversational-agent framework for text and voice, with an optimized Cloudflare host and portable customer-controlled deployment on Vercel, AWS, Google Cloud/Cloud Run, and Docker?

## Scope and freshness

The comparison prioritizes official documentation, official engineering posts, and source repositories. Current web documentation was read on the audit date. Source repositories were shallow-cloned and pinned to the commits listed below so that moving documentation could be checked against implementation shape. Marketing claims are treated as descriptions of product intent, not independently verified performance claims.

In scope:

- production conversational agent loops and harnesses;
- deterministic transactions and workflow suspension;
- tool/effect execution and replay;
- policy/guardrail execution;
- text streaming, cancellation, and voice interruption;
- persistence, recovery, evaluation, and release discipline;
- framework/harness/runtime boundary;
- cross-cloud lifecycle, state, queue, streaming, and container boundaries.

Out of scope:

- benchmarking model quality;
- selecting STT/TTS/telephony vendors;
- pricing comparison;
- duplicating full product/admin surfaces;
- coding-agent-only sandbox, patch, and repository mechanisms.

## Executive synthesis

No single reference is the template for Kuralle:

- **Sierra** contributes the best public production-CX principles: deterministic API interactions, layered safety, immutable releases, and conversation-derived tests.
- **OpenAI Agents SDK** demonstrates how small and comprehensible a runner-facing contract can be.
- **AI SDK** already supplies provider-portable multi-step tool mechanics, so Kuralle should customize only where its durable effect/control semantics add value.
- **LangGraph** makes checkpoint, interrupt, replay, and re-execution semantics explicit.
- **Mastra** demonstrates a broad TypeScript developer platform and durable workflow snapshots, but its breadth is not a target for Kuralle core.
- **Cloudflare Agents** is the runtime/platform: connections, SQLite, resumable chat, schedules, Durable Object lifecycle, and fibers.
- **PostgreSQL plus Hono** is the appropriate portable reference lifecycle: one atomic conversation commit, fenced ownership, cursor replay, and workers can run across function and container hosts.
- **Vercel, AWS, GCP, and Docker** should be capability profiles and adapters, not separate Kuralle execution semantics.
- **Dograh** is the end-product scope benchmark for a self-hosted voice platform, not a loop architecture to copy wholesale.
- **LiveKit Agents** supplies the minimum voice-turn contract: endpointing, barge-in, false-interruption recovery, and history truncated to what the user heard.

The decision is to keep Kuralle in the middle: a deterministic conversational framework/harness with explicit host and channel protocols.

## Source-pinned repositories

| Project | Repository snapshot inspected | Why inspected |
| --- | --- | --- |
| Cloudflare Agents | [`a7b29135acf127cdf4a44114652970d0a22300de`](https://github.com/cloudflare/agents/tree/a7b29135acf127cdf4a44114652970d0a22300de) | Agent/AIChatAgent lifecycle, SQLite, streams, fibers |
| OpenAI Agents JS | [`58844c7fbcee33e4cf404bbd18350f30627b07e1`](https://github.com/openai/openai-agents-js/tree/58844c7fbcee33e4cf404bbd18350f30627b07e1) | Runner, events, guardrails, handoffs, tracing |
| Mastra | [`adf6cc46fb92327b88884fb5a24c91d9adbceb17`](https://github.com/mastra-ai/mastra/tree/adf6cc46fb92327b88884fb5a24c91d9adbceb17) | Agent/workflow split, storage, observability/evals |
| LangGraph JS | [`592fd0cab0fd9287fab1b7c7fcfd4abc44675700`](https://github.com/langchain-ai/langgraphjs/tree/592fd0cab0fd9287fab1b7c7fcfd4abc44675700) | Checkpoint and interrupt semantics |
| Dograh | [`d91e4f5afd89820b77be40026888bf903f0762c9`](https://github.com/dograh-hq/dograh/tree/d91e4f5afd89820b77be40026888bf903f0762c9) | Full voice platform scope and Pipecat-based runtime |
| LiveKit Agents | [`fc22671dbeac1155f4b083569ecc00f0f2b1c67e`](https://github.com/livekit/agents/tree/fc22671dbeac1155f4b083569ecc00f0f2b1c67e) | Voice sessions, turn-taking, interruption, tools |

The Dograh snapshot contains roughly 255,150 Python/TypeScript lines under the simple audit count, with a 1,933-line `pipecat_engine.py` plus substantial telephony, provider, campaign, API, and UI code. These are scope indicators, not quality metrics. They support the boundary decision: a Dograh alternative is a product assembled around Kuralle, not a reason to move all Dograh responsibilities into Kuralle core.

## Detailed findings

### Cloudflare Agents: runtime, not framework logic

Cloudflare now describes a three-layer ecosystem: framework conventions and integrations, an agent harness for the loop/tools/context, and a platform/runtime for compute and state. Its Flue integration article says a turn can outlive an in-memory request and that `runFiber()` persists progress before work and checkpoints via `stash()`. [Cloudflare: Bringing more agent harnesses and frameworks to Cloudflare](https://blog.cloudflare.com/agents-platform-flue-sdk/)

The current fiber documentation distinguishes `keepAlive` from recovery: `runFiber` combines keep-alive with SQLite persistence; `startFiber` adds retained status, deduplicated acceptance, inspection, and cancellation. Recovery invokes `onFiberRecovered` from either activation or an alarm, including for agents without active client connections. It also explicitly says recovery policy is application-owned and that cancellation is cooperative. [Cloudflare: Durable execution with fibers](https://developers.cloudflare.com/agents/runtime/execution/durable-execution/)

`AIChatAgent` adds automatic message persistence to SQLite, resumable streaming, server/client/HITL tools, and the React hook. Cloudflare recommends starting there for chat. [Cloudflare: Agent class internals](https://developers.cloudflare.com/agents/runtime/lifecycle/agent-class/)

The chat documentation says messages are automatically persisted, streams resume after disconnect, and `this.messages` is the SQLite-loaded current history. [Cloudflare: Chat agents](https://developers.cloudflare.com/agents/communication-channels/chat/chat-agents/)

**Decision for Kuralle:**

- `AIChatAgent` owns transcript and resumable delivery on Cloudflare.
- Fiber lifecycle owns long-turn recovery, status, and cancellation.
- Kuralle owns a compact orchestration checkpoint and domain-effect journal in the same Durable Object domain.
- Portable recovery remains a first-class host feature, but the singleton sweeper is replaced by per-run fenced claims; it is not a parallel lifecycle manager on Cloudflare.

### Sierra: production customer-experience invariants

Sierra argues that function calling or ReAct alone does not provide sufficient consistency for production workflows, and describes composable skills plus deterministic API interactions and control flow. It also describes selectively bypassing an LLM where consistency is required. [Sierra: Meet the AI agent engineer](https://sierra.ai/blog/meet-the-ai-agent-engineer)

Its development lifecycle packages source, prompts, model-version dependencies, and an immutable knowledge snapshot into an atomic release. Annotated conversations become reproducible tests with mock APIs, run in parallel before release. [Sierra: The Agent Development Life Cycle](https://sierra.ai/blog/agent-development-life-cycle)

Its current defense-in-depth description layers grounded content, business rules, model supervisors, and deterministic guards, with simulations and continuous monitoring outside the runtime. [Sierra: Defense in depth in the age of agents](https://sierra.ai/blog/defense-in-depth-in-the-age-of-agents)

Sierra's 2026 voice benchmark description is also instructive: it uses grounded customer-service tasks, deterministic end-to-end scoring, diverse personas, environmental noise, and free-form turn-taking. [Sierra: tau-voice](https://sierra.ai/blog/tau-voice-benchmarking-real-time-voice-agents-on-real-world-tasks)

**Decision for Kuralle:** compile immutable agent releases; keep deterministic tool availability and transaction flows; separate fixed guards from model supervisors; make production failures promotable to replayable multi-turn tests.

### OpenAI Agents SDK: compact runner semantics

OpenAI's JS SDK exposes a reusable `Runner`/`run()` concept. Run options make streaming, maximum turns, cancellation via `AbortSignal`, sessions, and model-input filtering visible in one place. [OpenAI Agents SDK: Running agents](https://openai.github.io/openai-agents-js/guides/running-agents/)

Its guardrail documentation distinguishes execution modes and notes the latency/safety tradeoff of running input guardrails concurrently with model work. It waits for sibling guardrails in a batch to settle before throwing a tripwire result. [OpenAI Agents SDK: Guardrails](https://openai.github.io/openai-agents-js/guides/guardrails/)

It also has first-class handoff and tracing concepts. [OpenAI Agents SDK: Handoffs](https://openai.github.io/openai-agents-js/guides/handoffs/), [OpenAI Agents SDK: Tracing](https://openai.github.io/openai-agents-js/guides/tracing/)

**Decision for Kuralle:** preserve stronger transactional semantics, but reduce the user-facing run contract to similarly explicit inputs, stream, cancellation, session/host, and terminal output. Policy execution mode must be visible rather than an accidental consequence of processor defaults.

### Vercel AI SDK: do not rebuild commodity loop mechanics

AI SDK's `generateText`/`streamText` can execute multi-step tool calls when `stopWhen` is configured, repeatedly adding tool results until no tool call remains or a stop condition fires. Intermediate steps are exposed. [AI SDK: Tool calling and multi-step calls](https://ai-sdk.dev/docs/ai-sdk-core/tools-and-tool-calling)

**Decision for Kuralle:** use AI SDK for provider normalization, streaming, tool-call parsing, and ordinary step iteration. Retain Kuralle's custom `ModelTurnLoop` implementation only for effect-journal integration, deterministic source ordering, suspension, policy, and control events. Do not let a provider callback become the domain transaction boundary.

### LangGraph: explicit persistence and replay semantics

LangGraph saves graph state as per-step checkpoints organized into threads. Its documentation calls out human-in-the-loop, memory, time travel, and fault tolerance; successful sibling writes from a failed super-step can remain pending rather than be re-run. It also says replay re-executes later LLM calls, API requests, and interrupts. [LangGraph: Persistence](https://docs.langchain.com/oss/javascript/langgraph/persistence)

Interrupts persist state and resume through a `Command`, but the containing node restarts from the beginning. The documentation therefore warns about reordering interrupts and non-idempotent work before an interrupt. [LangGraph: Interrupts](https://docs.langchain.com/oss/javascript/langgraph/interrupts)

The current event-streaming API exposes separate concurrent projections and resumes from persisted state after an interrupt. [LangGraph: Event streaming](https://docs.langchain.com/oss/javascript/langgraph/event-streaming)

**Decision for Kuralle:** document replay boundaries with the same precision. A Kuralle suspension should say which function/node re-enters, which results replay, and which effects may reconcile. Separate bounded live projections from persisted replay.

### Mastra: broad TypeScript platform and workflow snapshots

Mastra positions agents, workflow pipelines, agent networks, RAG, observability, and a studio as one TypeScript platform. Its public product material recommends workflows where execution paths need explicit control. [Mastra: AI agents](https://mastra.ai/ai-agents)

Mastra snapshots serialize step states, outputs, execution path, suspended steps, retry counts, and resume context. They are persisted automatically when a workflow suspends. [Mastra: Workflow snapshots](https://mastra.ai/en/reference/workflows/snapshots)

Mastra has also introduced multi-turn evals, reflecting the shift from isolated answer grading to stateful conversation behavior. [Mastra: Introducing multi-turn evals](https://mastra.ai/blog/introducing-multi-turn-evals)

**Decision for Kuralle:** match explicit snapshots, suspension diagnostics, and multi-turn evaluation—not total platform breadth. Keep studio, RAG, and deployment products optional around the kernel.

### Dograh: product parity target, not kernel parity target

Dograh describes itself as a BSD-2 licensed, self-hostable alternative to Vapi and Retell with a visual workflow builder, BYO LLM/STT/TTS, telephony providers, MCP, test audio, test chat, human handoff, and deployment tooling. [Dograh repository and README](https://github.com/dograh-hq/dograh)

Its test-chat workflow can edit or replay user turns and regenerate subsequent replies and node transitions. The source layout spans API, UI, SDKs, evals, telephony, media/provider factories, workflow runtime, storage, and deployment.

**Decision for Kuralle:** use Dograh as the product acceptance benchmark. A surrounding application supplies telephony, provider management, campaigns, visual authoring, testing UI, billing, and operations. Kuralle supplies the compiled conversation/flow semantics beneath those features.

### LiveKit Agents: voice truth and turn-taking

LiveKit's turn documentation covers semantic/acoustic endpointing, VAD-only low-latency mode, STT endpointing, manual turn control, adaptive interruption handling, and false-interruption resume. Most importantly, when interrupted it stops speaking and truncates conversation history to the portion the user heard. [LiveKit: Turns overview](https://docs.livekit.io/agents/logic/turns/)

The false-interruption behavior matters: a voice framework cannot equate any detected audio with a confirmed user turn. It may resume the original speech when no actual words are transcribed.

**Decision for Kuralle:** require delivery acknowledgements and an explicit interruption signal from the voice adapter. Commit only the acknowledged output prefix. Keep VAD, endpointing, STT/TTS, playback, and false-interruption classification outside the kernel.

## Deployment-portability primary sources

### Ports and adapters: preserve semantic isolation, not interface proliferation

Cockburn's original hexagonal architecture describes an application insulated from external devices by ports, with adapters translating between each device and the application's protocol. That supports the kernel/host boundary, but it does not specify distributed commit, leasing, replay, or delivery guarantees. [Alistair Cockburn: Hexagonal architecture](https://alistair.cockburn.us/hexagonal-architecture)

**Decision for Kuralle:** use ports and adapters only at genuine I/O/lifecycle boundaries, combined with a functional kernel, fenced coordination, transactional inbox/outbox, versioned checkpoints, and conformance tests. Do not create a single optional-method host interface or a port for every internal class.

### Cloudflare: optimized stateful actor profile

Cloudflare fibers persist recovery metadata before work, checkpoint through SQLite-backed `stash`, and invoke recovery after Durable Object eviction through activation or alarms. The documentation also makes the important distinction that a recovered inline caller is gone and that managed fibers retain status/idempotent acceptance. [Cloudflare: Durable execution with fibers](https://developers.cloudflare.com/agents/runtime/execution/durable-execution/)

**Decision for Kuralle:** retain the optimized `AIChatAgent`/Durable Object/fiber host. It implements the universal Kuralle terminal, delivery, effect, and checkpoint contracts in a single actor domain; it does not define a different conversation engine.

### Vercel: invocation host with reconnectable transports

Vercel Functions create a new invocation per request, may reuse an instance, and scale to zero when idle. This excludes process memory as a conversation coordination authority. [Vercel: Functions lifecycle](https://vercel.com/docs/functions)

Current Vercel documentation says native WebSocket connections are supported and pinned to the Function for its maximum duration, while future connections are not guaranteed to reach the same Function. [Vercel: WebSocket support](https://vercel.com/kb/guide/do-vercel-serverless-functions-support-websocket-connections)

The concrete WebSocket guide qualifies that statement: `experimental_upgradeWebSocket` is experimental, each instance has its own connection hub, Redis shares events across instances, and clients must reconnect when the Function reaches its duration. [Vercel: realtime WebSocket chat](https://vercel.com/kb/guide/real-time-chat-websockets)

Function duration is plan/configuration dependent. As of the audit date, Fluid Compute documents 300 seconds for Hobby, 800 seconds generally for Pro/Enterprise, and an 1,800-second beta for supported runtimes; Workflows are the suggested unbounded-duration option. [Vercel: function duration](https://vercel.com/docs/functions/configuring-functions/duration)

Vercel Queues is currently beta and provides a durable append-only topic, retries, at-least-once delivery, and publish deduplication by idempotency key during retention. [Vercel: Queues](https://vercel.com/docs/queues)

**Correction / source nuance:** the high-level knowledge-base page says WebSockets are natively supported; the implementation guide simultaneously labels the upgrade API experimental and requires duration-bound reconnect. The architecture therefore treats WebSocket as an optional, experimental profile capability rather than the portable baseline. SSE plus cursor replay is the stable text path.

**Decision for Kuralle:** Vercel uses the serverless-Postgres profile. PostgreSQL is canonical; Vercel Queues/Workflow are optional outbox/continuation adapters. Do not depend on same-instance reconnect or certify long voice sessions by default.

### AWS: separate function and container profiles

Ordinary Lambda invocation timeout is configurable up to 900 seconds. Lambda can natively stream responses through Function URLs, `InvokeWithResponseStream`, and API Gateway proxy integration; a broken client connection does not stop the function. [AWS: Lambda timeout](https://docs.aws.amazon.com/lambda/latest/dg/configuration-timeout.html), [AWS: Lambda response streaming](https://docs.aws.amazon.com/lambda/latest/dg/configuration-response-streaming.html)

Lambda durable functions can checkpoint, wait, receive callbacks, and span invocations for up to one year. On resume the handler starts from the beginning, completed operations replay from checkpoints, and the durable operation sequence must remain deterministic. [AWS: Durable Execution SDK](https://docs.aws.amazon.com/durable-execution/), [AWS: durable execution key concepts](https://docs.aws.amazon.com/durable-execution/getting-started/key-concepts/)

AWS explicitly documents that retry/replay can repeat side effects; at-most-once and at-least-once are per attempt and do not automatically make an entire workflow exactly once. It recommends matching semantics to the side effect and using stable idempotency tokens. [AWS: durable execution idempotency and retries](https://docs.aws.amazon.com/durable-execution/patterns/best-practices/idempotency/)

Lambda's SQS event-source integration is at least once and can deliver duplicates, so handlers must be idempotent. [AWS: Lambda with SQS](https://docs.aws.amazon.com/lambda/latest/dg/with-sqs.html)

Application Load Balancers natively support persistent WebSocket upgrades, which makes ECS/Fargate the better AWS profile for long-lived realtime media. [AWS: Application Load Balancer listeners](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/load-balancer-listeners.html)

Step Functions Standard documents exactly-once *workflow execution* and long-running state, while Express is at least once. That service-level wording does not remove uncertainty from an external API that committed before acknowledgement; Kuralle must retain its effect ledger and downstream idempotency contract. [AWS: Step Functions](https://docs.aws.amazon.com/step-functions/latest/dg/welcome.html)

**Decision for Kuralle:** certify Lambda for text/webhooks/background continuations and ECS/Fargate for long WebSockets/voice. Lambda durable functions and Step Functions may drive serializable Kuralle continuations but do not replace kernel or effect semantics.

### Google Cloud: Cloud Run service and worker profiles

Cloud Run services support WebSockets without extra platform configuration, but each socket is still an HTTP request subject to timeout (currently up to 60 minutes). Clients must reconnect; session affinity is best effort; cross-instance state must be external. [Google Cloud: WebSockets on Cloud Run](https://docs.cloud.google.com/run/docs/triggering/websockets)

Cloud Run distinguishes services, jobs, worker pools, and long-lived instances. Services are stateless/autoscaled HTTP endpoints; worker pools are continuous pull workers without a load-balanced endpoint and do not autoscale by default. [Google Cloud: What is Cloud Run](https://docs.cloud.google.com/run/docs/overview/what-is-cloud-run), [Google Cloud: worker pools](https://docs.cloud.google.com/run/docs/deploy-worker-pools)

The container contract accepts OCI images and requires a service ingress container to listen on `0.0.0.0:$PORT`; a response must complete within the configured request timeout. [Google Cloud: Cloud Run container contract](https://docs.cloud.google.com/run/docs/container-contract)

Cloud Tasks is asynchronous, at least once, and explicitly unsuitable where an interactive user is waiting for a result. HTTP handlers must be idempotent. [Google Cloud: Cloud Tasks overview](https://docs.cloud.google.com/tasks/docs/dual-overview)

**Decision for Kuralle:** run Hono in a Cloud Run service, use Cloud SQL/PostgreSQL for the canonical portable commit, and use Cloud Tasks or a worker pool for outbox/deferred work. WebSocket voice requires reconnect and external state conformance; Cloud Tasks never carries the live token path.

### Docker: packaging and restart, not distributed semantics

Docker restart policies can restart a stopped container or recover it after the daemon restarts; Docker recommends restart policies rather than an in-container process manager. A restart policy does not checkpoint application work. [Docker: restart policies](https://docs.docker.com/engine/containers/start-containers-automatically/)

Docker volumes persist outside an individual container's lifecycle, but the default local volume is host-local and multi-replica services do not automatically share it. [Docker: volumes](https://docs.docker.com/engine/storage/volumes/)

**Decision for Kuralle:** publish one OCI image with `serve`, `work`, `relay-outbox`, and `migrate` commands. PostgreSQL is the production state authority. A local volume is appropriate for development/single-node installations, not the implied HA database.

## Cross-host synthesis

| Concern | Universal Kuralle semantic | Cloudflare | Vercel | AWS | Google Cloud | Docker |
| --- | --- | --- | --- | --- | --- | --- |
| turn ownership | renewable lease/actor plus fence | DO actor + revision/fence | Postgres fence | Postgres/DynamoDB fence | Postgres fence | Postgres fence |
| atomic command | inbox + snapshot + journal + events + outbox | DO SQLite transaction | Postgres transaction | Postgres or DynamoDB transaction | Cloud SQL Postgres transaction | Postgres transaction |
| continuation | versioned serializable descriptor | fiber | Postgres worker; Workflow optional | Lambda durable / worker; Step Functions optional | worker; Workflows optional | worker |
| async delivery | at least once + dedupe | queue/alarm/outbox | Queue/outbox | SQS/outbox | Cloud Tasks/outbox | Postgres/queue outbox |
| reconnect | durable event cursor | resumable chat | SSE baseline; duration-bound WS | streaming/SSE; container WS | SSE/WS with timeout | SSE/WS across restarts |
| canonical release | immutable artifact + thread pin | same | same | same | same | same |

The cross-host invariant is intentionally stronger than “the code runs”: a certified adapter must preserve command dedupe, stale-owner rejection, atomic state visibility, event replay, effect uncertainty, terminal convergence, and release pinning under injected failure.

## Comparison matrix

| Capability | Kuralle current | Most useful reference | Decision |
| --- | --- | --- | --- |
| Open-ended model/tool loop | Custom AI SDK loop | AI SDK, OpenAI SDK | Keep SPI; delegate commodity mechanics |
| Deterministic transactions | Strong flow engine | Sierra | Preserve and harden |
| Flow suspension/approval | Durable journal/signals | LangGraph, Mastra | Make checkpoint/re-entry semantics explicit |
| External effects | Journal plus idempotency key | LangGraph replay warnings; distributed-systems constraint | Add effect classes and `unknown` |
| Agent release identity | Flow digest, not whole agent release | Sierra | Compile immutable full release hash |
| Policy | Rich gates, implicit latency | Sierra, OpenAI guardrails | Compile lanes and latency/failure mode |
| Text stream | Typed events, good proxy headers | OpenAI SDK, Cloudflare | Keep; bound live memory |
| Voice interruption | Partial fields, no output commit | LiveKit | Add delivered-prefix protocol |
| Runtime recovery on CF | Kuralle leases/sweeper | Cloudflare fibers | Use native lifecycle and checkpoints |
| Cross-host recovery | Split stores, process-local mutex/sweeper assumptions | Cloud provider lifecycle docs; distributed commit patterns | Fenced atomic host contract plus conformance suite |
| Transcript persistence on CF | Bridge plus run/session copies | AIChatAgent | One transcript authority |
| Evaluation | Structural/golden base | Sierra, Mastra, Dograh | Multi-turn and voice release gates |
| Product surface | 31 packages, broad core exports | Dograh, Mastra | Keep optional products outside kernel |

## Alternatives considered

### Replace Kuralle with Mastra or LangGraph

Rejected. Both provide mature general workflow abstractions, but replacement would discard Kuralle's domain-specific flow/control/effect semantics and require rebuilding voice delivery and Cloudflare integration anyway. Selectively borrow explicit snapshot/interrupt contracts.

### Reduce Kuralle to an AI SDK/OpenAI Agents wrapper

Rejected. Commodity model/tool iteration is not Kuralle's differentiator. The durable transaction, policy, suspension, and handoff semantics justify a framework layer above those SDKs.

### Build telephony/STT/TTS directly into core

Rejected. Dograh's source shape shows this becomes a large provider/platform product. Media lifecycle changes faster than conversational decision semantics and has different deployment constraints. Define a strict channel adapter and publish a reference integration.

### Keep the current portable sweeper as Cloudflare's primary recovery mechanism

Rejected for the Cloudflare host. It duplicates current platform lifecycle capabilities and requires two recovery authorities. Portable/non-Cloudflare hosts retain recovery scanning, but replace the current exactly-one-sweeper assumption with multi-worker-safe fenced claims.

### Let the voice adapter rewrite history after interruption

Rejected. By the time a wrapper sees interruption, the core may already have persisted full generated text and advanced flow/control state. Output delivery must participate in the kernel commit.

## Decisions produced by the research

1. Kuralle's category is framework/harness, not runtime/platform or complete voice product.
2. Cloudflare `AIChatAgent` and fibers are the default host authority.
3. The runtime accepts compiled immutable agents, not raw authoring definitions.
4. Input origin and relationship to a flow are explicit.
5. Output becomes durable only after channel delivery acknowledgement.
6. Effects declare replay safety; uncertain writes suspend for reconciliation.
7. Policies compile into latency-aware lanes.
8. Live event fan-out is bounded; durable replay is cursor-based.
9. Voice, multi-turn, and recovery cases become release gates.
10. Cloudflare is an optimized host, not the only production architecture.
11. PostgreSQL/Hono is the portable reference host for Vercel, AWS, Cloud Run, and Docker.
12. Portability combines functional core, ports/adapters, fencing, transactional inbox/outbox, serializable continuations, capability profiles, and fault-injection tests.

## Open questions for implementation

- What exact `@cloudflare/ai-chat` hook provides chunk-level rendered/delivered acknowledgement for browser text? If it only confirms stream write, the contract must label that evidence accurately.
- For native realtime providers, which provider event is sufficiently stable to map audio playback to canonical text offsets? Some adapters may need token/item rather than character cursors.
- Should the effect journal and fiber checkpoint share one SQLite transaction through a Cloudflare-specific host extension, or is an ordered two-record protocol sufficient?
- Which JSON Schema dialect and extensions will stored flows support? The compiler should reject everything else deterministically.
- Which policies are allowed to buffer voice output, and what application-level override records acceptance of the latency cost?
- How much of the existing session abstraction remains valuable once each host owns transcript and lifecycle?
- Which PostgreSQL schema and retention policy should become the first supported atomic conversation repository migration?
- Should the first AWS portable store be RDS/PostgreSQL only, or must the initial certification also include DynamoDB transactions?
- Which Vercel Workflow and Lambda durable-function features are stable enough for optional optimized continuation adapters at the first release?
- Which Cloud Run voice topology is certified first: service WebSockets with reconnect, a long-lived instance profile, or an external media-session provider?

These questions do not block the architectural direction. Each is an adapter or product-policy decision with a safe default defined in the blueprint.
