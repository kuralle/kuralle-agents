# Kuralle deployment-portability architecture

**Decision date:** 2026-09-16  
**Applies to:** customer-controlled deployments on Cloudflare, Vercel, AWS, Google Cloud (including Cloud Run), and Docker-compatible infrastructure  
**Companion documents:** [audit](./README.md), [engineering blueprint](./BLUEPRINT.md), [source ledger](./prior-art/sources.md)

## Executive decision

Kuralle should support two equally valid deployment tracks:

1. an **optimized Cloudflare host** using `AIChatAgent`, Durable Objects, SQLite, WebSockets/resumable streams, alarms, and fibers; and
2. a **portable reference host** using the existing Hono transport plus PostgreSQL-backed state, fencing, inbox/outbox, event cursors, and one or more workers.

The portable host can run on Vercel Functions, AWS Lambda, AWS ECS/Fargate, Google Cloud Run, or ordinary Docker. Provider-native queues and durable workflow engines are optional accelerators behind the same semantic contract, not alternate definitions of how a Kuralle turn behaves.

This is not ports-and-adapters alone. The recommended combination is:

- **functional core / imperative shell** for deterministic conversation decisions;
- **hexagonal ports and adapters** at real I/O and lifecycle boundaries;
- **capability-negotiated host profiles** so deployments fail preflight instead of degrading silently;
- **fenced single-writer coordination** for each conversation turn;
- **transactional inbox/outbox** around the canonical snapshot, event, and effect journal;
- **checkpointed continuations** represented by serializable commands rather than captured closures;
- **snapshot plus append-only journal**, without turning the whole product into event sourcing;
- **adapter contract tests and fault injection** as the portability definition.

“Self-hosted on Cloudflare” means deployed into and controlled through the customer's Cloudflare account. It does not mean Cloudflare's runtime itself can be installed on customer infrastructure.

## Why ports and adapters are necessary but insufficient

Hexagonal architecture correctly keeps databases, queues, HTTP servers, cloud workflow engines, and channel providers outside the conversation kernel. It does not by itself define:

- which records must commit atomically;
- what happens when two replicas believe they own the same turn;
- whether a stale worker can write after its lease expires;
- how an accepted inbound command is deduplicated;
- how a committed job survives a crash before queue publication;
- which part of a continuation is replayed after process loss;
- what a reconnecting client can resume;
- which optional host capabilities an agent requires.

A collection of `SessionStore`, `RunStore`, `Scheduler`, and `EventLog` ports can therefore be perfectly “hexagonal” while still permitting split-brain execution and partial commits. Portability must be defined by semantics and failure behavior, not by TypeScript interface compatibility.

The governing rule is:

> The kernel decides; the host commits; adapters preserve the same externally observable invariants on every supported platform.

## Existing repository assets and gaps

Kuralle already contains most of the raw pieces. The work is consolidation and hardening, not a greenfield runtime.

| Existing asset | Reuse | Required change |
| --- | --- | --- |
| `@kuralle-agents/hono-server` | Portable Fetch/Hono HTTP, SSE, WebSocket, event-cursor, and deployment routes | Separate transport lifetime from turn lifetime; make reconnect/cursor behavior a required host contract |
| `@kuralle-agents/deployment` | Immutable artifacts, runtime revisions, capability preflight, weighted releases, thread pins | Add standardized host-semantic capabilities and persist the selected deployment profile |
| `PostgresSessionStore` / `PostgresRunStore` | Portable durable storage and optimistic concurrency | Replace independent session/run/event writes with one narrow atomic conversation commit |
| `PostgresThreadExecutionCoordinator` | Renewable distributed turn exclusion | Return a monotonically increasing fencing token and reject every stale commit |
| `SessionEventLog` | Stable event IDs and cursor replay | Commit externally visible durable events with the canonical turn commit; stop swallowing append failure |
| `Scheduler` | Minimal provider-independent enqueue surface | Introduce durable acceptance, delivery IDs, retry metadata, and outbox-driven publication |
| `@kuralle-agents/cf-agent` | Optimized actor host | Make fibers the lifecycle adapter while retaining Kuralle's semantic effect ledger |
| in-process `SessionMutex` / `RunMutex` | Local optimization and tests | Never treat as a multi-replica correctness boundary |

Four concrete cross-host risks are visible in the current code:

1. `Runtime` serializes sessions and runs with process-local mutexes. A separate deployment router lease helps the hosted HTTP path, but core semantics do not require it.
2. `PostgresThreadExecutionCoordinator` prevents concurrent acquisition but has no fencing token. A paused stale owner can resume after takeover and attempt writes.
3. session, run state, steps, audit, and stream events use separate persistence calls. `Runtime.emit` appends events in the background and suppresses failure.
4. the run sweeper explicitly requires exactly one sweeper per `RunStore` because its mutex is process-local. That assumption does not survive ordinary autoscaling.

These are deployment-portability release blockers. Optimistic version checks reduce damage but do not provide an atomic command boundary, durable queue publication, or stale-owner fencing across all records.

## Target architecture

```text
web / messaging / telephony / LiveKit / custom channel
                    │
          InputEnvelope + delivery acknowledgement
                    ▼
          HTTP / SSE / WebSocket transport adapter
                    │
                    ▼
       ┌──────────────────────────────────────────┐
       │ Kuralle host semantic contract           │
       │ acquire fenced turn ownership            │
       │ load immutable snapshot                  │
       │ commit inbox + snapshot + journal        │
       │        + durable events + outbox atomically
       │ drive continuation, cancellation, replay │
       └──────────────────────────────────────────┘
                    │
                    ▼
       Kuralle conversation kernel
       compiled agent · flow reducer · policy plan
       effect intents · output proposals · terminal algebra
                    │
          ┌─────────┴─────────┐
          ▼                   ▼
  portable Postgres host   optimized native host
  Hono + workers           Cloudflare DO/fibers
  Vercel/AWS/GCP/Docker    optional AWS/Vercel/GCP durability
```

The kernel never asks which cloud it is running on. It receives an immutable snapshot and explicit command, then produces commit material and effect intents. The imperative host performs model calls, tool calls, policy I/O, persistence, delivery, scheduling, and recovery through small ports.

## Architectural primitives

### 1. Functional conversation kernel

Retain the `TurnSnapshot -> KernelCommit` direction in the main blueprint. Move clocks, random IDs, model calls, tools, stores, and transports out of reducers. A replay with the same snapshot, command, and recorded effect results must choose the same next transition.

This boundary is more important than a cloud abstraction. It makes the same behavior executable inside a Durable Object, a Lambda durable replay, a Cloud Run worker, or a Docker process.

### 2. Narrow ports grouped by semantic responsibility

Do not introduce a single `RuntimeHost` with dozens of optional methods. Use role interfaces and assemble only those needed by a profile:

```ts
type FenceToken = string; // decimal string: JSON-safe, compared numerically by the adapter

interface ConversationRepository {
  load(key: ConversationKey): Promise<ConversationRecord | null>;
  commit(command: ConversationCommit): Promise<CommitResult>;
}

interface TurnCoordinator {
  acquire(request: AcquireTurn): Promise<TurnLease | null>;
}

interface TurnLease {
  readonly ownerId: string;
  readonly fence: FenceToken;
  readonly signal: AbortSignal;
  renew(): Promise<void>;
  release(): Promise<void>;
}

interface ContinuationPort {
  start(command: StartContinuation): Promise<ContinuationRef>;
  signal(command: SignalContinuation): Promise<void>;
  cancel(command: CancelContinuation): Promise<void>;
  inspect(ref: ContinuationRef): Promise<ContinuationStatus | null>;
}

interface QueuePublisher {
  publish(message: OutboxMessage): Promise<PublishReceipt>;
}

interface LiveEventTransport {
  publishVolatile(stream: string, events: readonly TurnEvent[]): Promise<void>;
  close(stream: string, terminal: TurnTerminal): Promise<void>;
}
```

`ConversationRepository.commit` is deliberately deeper than today's individual stores. It is the consistency boundary; provider-specific storage classes can remain behind it.

### 3. Atomic conversation commit

```ts
interface ConversationCommit {
  readonly key: ConversationKey;
  readonly commandId: string;
  readonly expectedRevision: number;
  readonly fence: FenceToken;
  readonly snapshot: SerializedTurnSnapshot;
  readonly transcript: readonly TranscriptAppend[];
  readonly effects: readonly EffectJournalMutation[];
  readonly events: readonly StoredTurnEvent[];
  readonly outbox: readonly OutboxMessage[];
  readonly terminal?: TurnTerminal;
}

type CommitResult =
  | { kind: 'committed'; revision: number; eventCursor: string }
  | { kind: 'duplicate'; revision: number; eventCursor: string }
  | { kind: 'conflict'; actualRevision: number }
  | { kind: 'fence_rejected'; currentFence: FenceToken };
```

The reference PostgreSQL transaction is:

```text
BEGIN
  verify lease.fence == conversation.current_fence
  INSERT inbox(command_id) ON CONFLICT -> return duplicate receipt
  verify conversation.revision == expected_revision
  update snapshot and revision
  append transcript entries that have delivery evidence
  append effect-journal mutations
  append durable turn events
  insert outbox records
COMMIT
```

Model inference and external effects must never run while this database transaction is open. Only the resulting state transition is atomic.

Cloudflare may implement the same semantic operation with one Durable Object SQLite transaction. A DynamoDB implementation may use a transaction. A host that cannot atomically maintain these records does not satisfy the production profile.

### 4. Renewable lease plus fencing

A renewable lease answers “who should be working now?” A fencing token answers the more important question “whose writes are still valid?”

Every successful acquisition increments a per-conversation counter. The token is included in snapshot, journal, event, and terminal commits. After owner B takes over with fence `42`, delayed owner A with fence `41` cannot write even if its process resumes.

Lease loss must abort local model/tool/channel work, but cancellation is cooperative; the repository fence is the final authority.

The portable sweeper must claim each candidate with the same coordinator or an atomic database claim. There is no global “exactly one sweeper” requirement. Multiple sweepers may scan; only a fenced owner may recover a turn.

### 5. Transactional inbox and outbox

The inbox deduplicates inbound messages, webhook retries, queue redelivery, approval signals, and reconnect submissions by stable `commandId`.

The outbox makes queue/event publication follow the state commit:

1. commit state plus an unpublished outbox row;
2. relay claims rows with a lease or `FOR UPDATE SKIP LOCKED`;
3. publish with the outbox row ID as idempotency key;
4. record the provider receipt or retry.

Publication is at least once. Consumers deduplicate. This avoids the impossible cross-provider transaction between PostgreSQL and SQS, Cloud Tasks, Vercel Queues, Pub/Sub, or a Redis stream.

The outbox is for host work and delivery notifications. It does not make arbitrary external business effects exactly once; those retain the effect classes and `unknown` state from the main blueprint.

### 6. Checkpointed continuations, not captured closures

The portable contract must describe durable work as data:

```ts
interface StartContinuation {
  readonly id: string;
  readonly commandId: string;
  readonly conversation: ConversationKey;
  readonly releaseDigest: string;
  readonly kind: 'turn' | 'resume' | 'wake' | 'reconcile' | 'maintenance';
  readonly checkpointVersion: number;
  readonly payload: JsonValue;
}

interface ContinuationCheckpoint {
  readonly continuationId: string;
  readonly releaseDigest: string;
  readonly phase: KernelPhase;
  readonly snapshotRevision: number;
  readonly effectCursor: number;
  readonly deliveryCursor?: string;
  readonly resumePayload: JsonValue;
}
```

The portable Postgres driver persists this descriptor and lets a worker resume the kernel. Native adapters may map it to Cloudflare fibers, AWS Lambda durable operations, Vercel Workflow, Google Workflows, or Step Functions, but the descriptor and Kuralle commit remain canonical.

Do not compile a Kuralle flow into five independent cloud workflow DSLs. That would duplicate transition semantics, make releases provider-specific, and create migration traps. Native workflow systems should wake, wait, retry, and invoke the same kernel—not redefine the business graph.

AWS Lambda durable functions replay the handler from the beginning and require the same deterministic durable-operation sequence. This makes them a valid optimized continuation adapter only after the kernel boundary is deterministic and all nondeterminism is recorded as operations. Their checkpoints do not replace Kuralle's domain-effect uncertainty rules.

### 7. Capability-negotiated host profiles

Extend the existing `RuntimeRevision.capabilities` and artifact preflight rather than inventing a second compatibility system.

```ts
type HostCapabilityId =
  | 'commit.atomic-conversation@1'
  | 'coordination.fenced-turn@1'
  | 'continuation.checkpointed@1'
  | 'events.cursor-replay@1'
  | 'transport.http-stream@1'
  | 'transport.websocket@1'
  | 'channel.voice-realtime@1'
  | 'scheduler.delayed@1'
  | 'storage.blob@1';

interface DeploymentProfile {
  id: 'cloudflare-actor' | 'portable-postgres' | 'serverless-postgres' | 'container-postgres';
  runtimeRevisionId: string;
  capabilities: readonly RuntimeCapability[];
  limits: {
    maxRequestMs?: number;
    maxConnectionMs?: number;
    localDisk: 'none' | 'ephemeral' | 'persistent-single-host';
  };
}
```

Limits are supplied by deployment configuration and current adapter discovery; do not hard-code plan-specific vendor limits into the kernel. Agent compilation declares semantic requirements. Deployment preflight returns path-specific diagnostics for missing capabilities.

Capability negotiation should not normalize every platform to the lowest common denominator. An agent can require voice WebSockets and reject a profile, while a text/SSE agent deploys successfully to the same provider.

### 8. Control plane and data plane separation

The existing deployment package is already the control-plane nucleus:

- immutable agent artifacts;
- runtime revisions and capabilities;
- releases and weighted allocation;
- thread-to-release pins;
- configuration and secret generations.

Keep that metadata independent of the data-plane host. A thread stays pinned to the same release digest while its turn is in flight. Moving a deployment from Cloudflare to Cloud Run changes the runtime profile, not the agent artifact or conversational state schema.

Migration tooling must understand storage schema/checkpoint versions separately from agent release versions.

### 9. Transport lifetime is not turn lifetime

HTTP, SSE, and WebSocket connections are projections of a durable turn. Disconnecting does not determine success or cancellation. Clients reconnect with an event cursor and receive persisted events from the repository/event store.

This principle handles every target:

- Cloudflare can offer resumable chat streams;
- Vercel WebSockets are currently tied to a function instance and its maximum duration;
- Cloud Run WebSockets are requests with a configured timeout and require reconnect;
- Lambda response streaming can continue billing/execution after the client disconnects;
- Docker/container connections disappear during rollout or restart.

The `SessionEventLog` cursor shape is worth preserving, but durable event append must participate in the conversation commit. Volatile token deltas may use live fan-out; control, delivery, effect, and terminal events may not be silently lost.

## Deployment profiles

### Platform matrix

| Target | Recommended execution profile | Canonical state | Continuation / jobs | Live transport | Voice suitability |
| --- | --- | --- | --- | --- | --- |
| Cloudflare | Stateful actor | DO SQLite / `AIChatAgent` transcript | fibers + alarms; queues/workflows where independent | native WebSocket/resumable chat/SSE | Preferred optimized edge profile |
| Vercel | Stateless/Fluid function + portable workers | PostgreSQL; Redis only for fan-out/cache | Postgres continuation first; Queues/Workflow adapter optional | HTTP/SSE preferred; WebSocket is experimental API and duration-bound | Text/control plane good; long media session opt-in only |
| AWS Lambda | Stateless request or Lambda durable function | PostgreSQL/RDS or DynamoDB adapter | Lambda durable functions, SQS, EventBridge; Step Functions optional | response streaming; API Gateway for request paths | Text/background good; not the default long-lived media host |
| AWS ECS/Fargate | Long-lived container | PostgreSQL/RDS; optional Redis | SQS/EventBridge or portable worker | ALB HTTP/SSE/native WebSocket | Strong full voice/container profile |
| Google Cloud Run service | Autoscaled stateless container | Cloud SQL PostgreSQL; optional Memorystore | Cloud Tasks/Workflows or portable worker | HTTP/SSE/WebSocket with timeout/reconnect | Good with external state and reconnect-aware media |
| Google Cloud Run worker pool | Continuous pull worker | Cloud SQL PostgreSQL | pull queue / Postgres outbox relay | no public load-balanced endpoint | Background worker only |
| Docker / Compose | Long-lived app + worker | PostgreSQL; volume only for single-host/dev | Postgres outbox/worker; optional Redis/queue | Hono HTTP/SSE/WebSocket | Strong when operator supplies HA/networking |

### Cloudflare

Keep the main blueprint's `AIChatAgent` and fiber design as an optimized adapter. Durable Object single-threaded ownership is a natural per-agent coordination boundary, but Kuralle should still use revision checks and stable command IDs because messages, webhooks, queues, and recovery can be redelivered.

Fiber snapshots contain only the compact Kuralle continuation checkpoint. `AIChatAgent` owns its chat transcript and resumable stream. Kuralle owns flow state, policy decisions, delivery evidence, and the domain-effect journal. These should share the Durable Object's transactional domain where the SDK permits it.

### Vercel

Use a Vercel Function as the Hono request/stream adapter and keep canonical state in PostgreSQL. Vercel Functions are invocation-oriented and scale to zero, so process memory cannot coordinate conversations. Current Vercel documentation says WebSockets are supported, but the upgrade API is explicitly experimental, a connection is pinned to one function, and it closes at the function's maximum duration. Treat `transport.websocket` as an optional profile capability; use SSE plus cursor replay as the stable text baseline.

Vercel Queues currently provide at-least-once delivery and publish deduplication during retention. They fit the outbox relay, not the atomic conversation commit. Vercel Workflow can optimize long waits later, but the initial supported profile should work with PostgreSQL and ordinary function/worker invocations.

Do not advertise Vercel Functions as the default media-session host for long voice calls until the experimental WebSocket surface and duration/reconnect behavior pass the voice conformance suite. Vercel remains suitable for the product UI, API, text agents, webhooks, and control plane.

### AWS

Offer two profiles:

- **Lambda:** Hono/Fetch request handling, native response streaming where available, PostgreSQL/DynamoDB state, SQS outbox consumption, and optional Lambda durable execution for checkpoint/wait/callback workflows.
- **ECS/Fargate:** the portable container image behind an Application Load Balancer, plus the same database and queue. This is the safer default for long WebSockets and realtime voice.

Normal Lambda invocations have a 15-minute maximum. Lambda durable executions can span invocations for up to one year, but replay starts the handler from the top and requires deterministic durable-operation ordering. The adapter must therefore wrap the serializable Kuralle continuation rather than execute today's mutable `Runtime` wholesale inside a replay handler.

SQS invokes at least once; every consumer uses command/outbox IDs for dedupe. Step Functions may coordinate coarse jobs or human callbacks, but its workflow-level guarantees must not be described as exactly-once external effects. Kuralle's journal remains the effect truth.

### Google Cloud / Cloud Run

Deploy the same OCI image as:

- a **Cloud Run service** for Hono HTTP/SSE/WebSocket traffic;
- a **worker pool** or autoscaled service consumer for continuous/background work; or
- a job for finite operational tasks such as migrations and batch evals.

Cloud Run WebSockets require no special platform configuration, but they are still requests, currently time out at up to 60 minutes, require reconnect, and can land on another instance after reconnect. Session affinity is best effort. Canonical state and event cursors therefore live in Cloud SQL/PostgreSQL; Redis or another relay may fan events across instances.

Cloud Tasks is at-least-once and explicitly unsuitable when an interactive user is waiting for the result. Use it for deferred continuation wakes, outbox dispatch, and maintenance—not the live token path. Google Workflows is optional for coarse long-running orchestration. Cloud Run worker pools have no load-balanced endpoint and no automatic scaling by default, so they are a worker profile, not the public host.

### Docker

Publish one OCI image with separate commands for `serve`, `work`, `relay-outbox`, and `migrate`. The production reference Compose shape is:

```yaml
services:
  api:
    image: ghcr.io/kuralle/host:${KURALLE_IMAGE_TAG}
    command: ["serve"]
    restart: unless-stopped
    environment:
      DATABASE_URL: ${DATABASE_URL}
  worker:
    image: ghcr.io/kuralle/host:${KURALLE_IMAGE_TAG}
    command: ["work"]
    restart: unless-stopped
    environment:
      DATABASE_URL: ${DATABASE_URL}
```

The image handles `SIGTERM` by refusing new turn acquisitions, aborting/parking active work, persisting recoverable checkpoints, and waiting for a bounded drain period. A restart policy restarts processes but is not durability. PostgreSQL remains the production state authority.

Docker volumes persist outside a container's lifecycle, but a default local volume belongs to one host. Use it for development, embedded single-node installations, or caches—not as the implied multi-replica conversation database. Production documentation must include database backup/restore, schema migration, secret injection, readiness, and observability.

## Package evolution

Build on current packages with the following destination:

```text
@kuralle/kernel
  deterministic compiled-agent and turn semantics; no cloud or database imports

@kuralle/host-contract
  repository, fenced coordination, continuation, event, queue, lifecycle types
  adapter conformance suite and fault-injection fixtures

@kuralle/host-postgres
  atomic conversation repository, inbox/outbox, leases/fences, continuation claims
  evolves current postgres-store rather than duplicating it

@kuralle/host-hono
  Fetch/Hono request, SSE, WebSocket, cursor resume, health/readiness, shutdown
  evolves current hono-server

@kuralle/host-cloudflare
  AIChatAgent, fibers, DO SQLite, alarms, Cloudflare stream bridge
  evolves current cf-agent

@kuralle/provider-vercel
@kuralle/provider-aws
@kuralle/provider-gcp
  small deployment kits: queue/workflow adapters, manifests, IaC examples, diagnostics

@kuralle/deployment
  immutable artifacts, runtime profile/capabilities, release/thread pinning
```

Provider packages should remain small. The portable host is not copied into each provider kit. AWS/GCP/Vercel packages bind native primitives and ship deployment templates around the same host contract.

Redis and Upstash remain useful for fan-out, ephemeral presence, rate limiting, and cache. They should not become the reference canonical store for a multi-record conversation commit unless an adapter can prove equivalent atomicity and fencing semantics.

## Host bootstrap example

```ts
const profile = defineDeploymentProfile({
  id: 'container-postgres',
  runtimeRevisionId: process.env.KURALLE_RUNTIME_REVISION!,
  capabilities: [
    { id: 'commit.atomic-conversation', version: '1.0.0' },
    { id: 'coordination.fenced-turn', version: '1.0.0' },
    { id: 'continuation.checkpointed', version: '1.0.0' },
    { id: 'events.cursor-replay', version: '1.0.0' },
    { id: 'transport.http-stream', version: '1.0.0' },
    { id: 'transport.websocket', version: '1.0.0' },
  ],
  limits: {
    localDisk: 'ephemeral',
  },
});

const release = await deployment.resolvePinnedRelease({ tenantId, threadId });
assertArtifactCompatible(release.artifact, profile);

const host = createKuralleHost({
  profile,
  repository: new PostgresConversationRepository(pool),
  coordinator: new PostgresFencedTurnCoordinator(pool),
  continuations: new PostgresContinuationDriver(pool),
  liveEvents: new PostgresNotifyEventTransport(pool),
  model: createAiSdkModelLoop(modelRegistry),
  effects: createEffectBroker(toolRegistry),
});

export default createHonoDeploymentRouter({ host, deployment });
```

Cloudflare constructs the same kernel-facing host from DO/Agents primitives. AWS or GCP replace selected infrastructure ports; the kernel and artifact are unchanged.

## Adapter conformance suite

An adapter is supported only when the same black-box scenarios pass against its real transactional substrate and lifecycle simulator.

| Scenario | Required invariant |
| --- | --- |
| duplicate inbound command | one logical input, turn, transcript append, and effect intent |
| two replicas acquire one thread | one winner; loser receives conflict without model/effect work |
| lease expires during slow tool | takeover receives higher fence; stale owner cannot commit |
| crash after atomic commit before queue publish | outbox relay eventually publishes; consumer dedupes repeats |
| crash after external write before effect finalization | effect becomes `unknown` or reconciles; never blind-retries a non-idempotent write |
| event append failure | canonical commit fails or retains an outbox/event record; no silent terminal loss |
| disconnect mid-stream | turn lifecycle follows policy; reconnect resumes from durable cursor |
| cancel races terminal completion | one terminal state across repository, stream, trace, and continuation |
| approval/wait resumes on another replica | pinned release and checkpoint version remain stable |
| deployment rolls during active turn | in-flight thread uses pinned artifact/runtime; new thread uses new allocation |
| process/instance termination | bounded drain or recoverable checkpoint; no permanent `running` lease |
| multiple sweepers | duplicate scans are safe; only fenced claim performs recovery |

Run the suite against:

- in-memory reference components for fast semantics;
- PostgreSQL with multiple real connections and forced connection loss;
- Cloudflare local runtime with eviction/restart;
- a Vercel-style invocation harness that discards all process memory between requests;
- Lambda durable replay tests plus SQS duplicate batches;
- a Cloud Run/Docker container killed with `SIGTERM` and `SIGKILL`.

Provider certification is per capability. For example, a Vercel text/SSE profile can be supported before its experimental WebSocket profile passes voice tests.

## Migration sequence

### Slice P0 — state the supported profiles

1. Add this architecture decision and platform matrix.
2. Add deployment-profile IDs and standardized semantic capability names to `@kuralle-agents/deployment`.
3. Make preflight report missing host capabilities and configured limits.

**Acceptance:** an incompatible voice or durability requirement fails before traffic routing.

### Slice P1 — fenced turn ownership

1. Add a monotonic fence column to the Postgres coordinator.
2. Return the fence in `ThreadExecutionLease`.
3. Require it on every production conversation commit.
4. Replace single-sweeper correctness with per-run fenced claims.

**Acceptance:** a deliberately resumed stale owner cannot update any canonical record.

### Slice P2 — atomic Postgres conversation repository

1. Introduce inbox, snapshot, effect journal, durable event, and outbox tables/migrations.
2. Implement `ConversationRepository.commit` in one transaction.
3. Adapt current `SessionStore`, `RunStore`, and `SessionEventLog` reads during migration.
4. Remove background-suppressed durable event append from the production path.

**Acceptance:** every injected commit failure leaves either the old revision or the complete new revision—never a mixture.

### Slice P3 — portable continuation and worker

1. Persist serializable continuation descriptors/checkpoints.
2. Implement multi-worker fenced claims and delayed wakes.
3. Publish jobs through the outbox relay.
4. Add graceful shutdown and cursor resume to the Hono host.

**Acceptance:** the same OCI image survives kill/restart while a turn, wait, and scheduled wake are active.

### Slice P4 — portable provider kits

1. Vercel Function/SSE template, Postgres binding, optional Queue/Workflow adapter.
2. AWS Lambda streaming and ECS/Fargate templates, SQS adapter, optional durable-function driver.
3. Cloud Run service and worker templates, Cloud Tasks adapter, optional Workflows driver.
4. Docker Compose production reference with migrations, health checks, and backups guidance.

**Acceptance:** one compiled agent and scenario corpus passes without semantic forks on every text profile.

### Slice P5 — Cloudflare optimized host

Complete the fiber work from Blueprint Slice 6 against the same host conformance suite. The Cloudflare adapter is allowed a different storage/lifecycle implementation, not different terminal, effect, delivery, or replay semantics.

**Acceptance:** Cloudflare passes the universal suite plus DO eviction and resumable-chat extensions.

### Slice P6 — voice certification

Run the delivery/interruption suite only on profiles declaring `channel.voice-realtime`. Certify Cloudflare and container profiles first; add Cloud Run after forced timeout/reconnect tests; treat Vercel WebSockets as experimental until the provider surface and full suite stabilize.

**Acceptance:** history equals delivered speech across reconnect, barge-in, false interruption, process loss, and deployment rollout.

## Rejected alternatives and flip conditions

### One lowest-common-denominator serverless API

Rejected because it would discard Durable Object locality, container WebSockets, native durable waits, and background workers while still failing to guarantee atomic state. Reconsider only if the supported product becomes text-only, request/response-only, and has no durable effects or waits.

### Cloud-native workflow engine as the canonical state machine

Rejected because Kuralle would have separate semantics and release artifacts for Cloudflare, AWS, GCP, and Vercel. Use native workflows as continuation adapters. Reconsider for a provider-exclusive product that intentionally abandons migration portability.

### Kubernetes as the portability layer

Rejected as a required baseline. Kubernetes standardizes containers, not effect replay, turn fencing, event cursors, or atomic commits, and would exclude simple Docker and function deployments. It can host the container profile without changing the architecture.

### Full event sourcing

Rejected. Kuralle needs an append-only effect/event journal and immutable release identity, but rebuilding every projection from all historical token and model events would increase cost and schema-evolution burden. Reconsider only if audit/regulatory requirements demand complete deterministic reconstruction and the event schema is governed accordingly.

### Redis lock plus independent stores

Rejected as the reference correctness design. A lock without a fence permits stale writers; independent state/event/queue records preserve partial-commit windows. Redis remains useful for transient fan-out and caches.

## Definition of portable

Kuralle is deployment-portable when all of the following are mechanically true:

- the same compiled agent artifact executes on every certified host;
- the kernel imports no cloud SDK, database driver, or transport implementation;
- one documented atomic commit owns inbox dedupe, snapshot revision, journal mutations, durable events, and outbox records;
- every multi-replica turn has renewable ownership plus a fencing token;
- external queue delivery is treated as at least once and consumers deduplicate;
- continuation checkpoints are versioned, serializable data;
- reconnect uses a durable event cursor and never assumes sticky process memory;
- deployment preflight rejects missing capabilities and unsafe limits;
- platform-native durability does not change Kuralle flow, terminal, delivery, or effect semantics;
- the host conformance and fault-injection suite passes on the claimed profile;
- operators receive explicit backup, migration, drain, observability, and recovery contracts.

That gives Kuralle a real portability boundary: optimized where a platform is strong, predictable where it is generic, and honest where a host cannot provide a required capability.
