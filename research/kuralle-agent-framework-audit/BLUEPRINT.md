# Kuralle vNext engineering blueprint

This blueprint turns the audit findings into a build contract. It starts with behavior-level pseudocode, then defines TypeScript boundaries and migration slices. Names are illustrative; the invariants and ownership boundaries are normative.

## 1. Design laws

1. **One semantic turn, one terminal outcome.** Promise result, stream terminal event, persisted run state, and host/fiber status must agree.
2. **Input provenance is data.** Never infer whether input starts, resumes, or digresses from a flow by checking which mutable queue contains it.
3. **Conversation history records delivery, not generation.** The transcript contains only assistant content released to a text client or acknowledged as heard by a voice adapter.
4. **External exactly-once is not locally manufactureable.** The journal controls replay; the destination must enforce idempotency, or the outcome can be `unknown`.
5. **Authoring definitions do not execute.** Definitions compile into validated, immutable runtime IR first.
6. **The kernel has no process lifecycle.** A host owns connections, storage transactions, wakeup, recovery, and cancellation transport.
7. **A platform has one transcript authority.** Cloudflare uses `AIChatAgent.messages`; another host may choose a different store, but the kernel never maintains a competing copy.
8. **Voice is a delivery protocol, not a boolean.** Capabilities and acknowledgements replace `voiceMode`.
9. **Latency-affecting policy is visible at compile time.** A policy plan states buffering, timeout, failure behavior, and channel compatibility.
10. **Optional products depend on the kernel.** Knowledge, memory, workspace, skills, dynamic authoring, schedulers, and studios do not enlarge the kernel contract.
11. **Every multi-replica turn is fenced.** A renewable lease coordinates work; a monotonically increasing fence rejects writes from a stale owner after takeover.
12. **One atomic commit defines an accepted command.** Inbox dedupe, snapshot revision, journal mutations, durable events, and outbox rows either commit together or do not commit.
13. **Transport lifetime is not turn lifetime.** Disconnect and instance loss are recovered through a durable event cursor and continuation checkpoint, never sticky process memory.
14. **Portability is a tested semantic profile.** Provider adapters may optimize lifecycle primitives but may not redefine terminal, delivery, effect, replay, or release-pinning behavior.

## 2. Turn algorithm — pseudocode first

```text
COMPILE AGENT(definition):
  validate unique ids, referenced agents, routes, flow graphs, tool scopes
  compile every runtime schema; reject schemas without a real validator
  resolve explicit operating mode and allowed transitions
  compile policy lanes and calculate their buffering/latency properties
  validate effect classes and idempotency requirements
  freeze canonical representation
  return CompiledAgent(versionHash = hash(canonical representation))

HANDLE TURN(command, host):
  assert command.idempotencyKey
  compiled := host.loadCompiledAgent(command.release)
  prior := host.loadKernelSnapshot(command.threadId)
  input := normalize to immutable InputEnvelope with explicit origin

  begin host lifecycle operation keyed by command.idempotencyKey
  emit turn.started

  try:
    snapshot := REDUCE_INPUT(prior, input)
    preflight := RUN_BLOCKING_INPUT_POLICIES(compiled.policyPlan, snapshot)
    if preflight denies:
      return COMMIT_TERMINAL(policy_denied)

    loop until terminal, suspended, or model budget exhausted:
      decision := KERNEL_NEXT(compiled, snapshot)

      match decision:
        deterministic_transition:
          snapshot := REDUCE_TRANSITION(snapshot, decision)
          checkpoint snapshot

        request_model:
          for each model event:
            on proposed text:
              filter with deterministic streaming policies
              emit output.proposed but DO NOT append transcript
            on tool intent:
              authorize against compiled tool scope and policy
              execute through EFFECT BROKER
              reduce committed result into snapshot
              checkpoint snapshot
            on model completion:
              retain generated output as a proposal

        request_delivery:
          send output proposal to channel adapter
          receive monotonic DeliveryAck events
          commit only acknowledged content to transcript
          if interrupted:
            cancel outstanding model/tool/delivery work
            reduce terminal interrupted outcome
          else:
            reduce delivered outcome

        suspend:
          checkpoint suspension descriptor
          return COMMIT_TERMINAL(suspended)

        handoff:
          reduce immutable agent transition
          checkpoint snapshot

        complete:
          return COMMIT_TERMINAL(completed)

  catch cancellation:
    return COMMIT_TERMINAL(aborted)

  catch failure:
    return COMMIT_TERMINAL(failed with safe public error)

COMMIT TERMINAL(outcome):
  atomically persist kernel snapshot and terminal outcome
  emit exactly one turn.terminal(outcome)
  close live event stream
  schedule non-critical maintenance separately
  return the same outcome to the caller
```

The model may propose actions and output, but only the kernel/host commit boundary makes them durable facts.

## 3. Authoring versus runtime IR

### 3.1 Authoring API

Keep authoring ergonomic, but make the operating mode explicit instead of deriving it from populated fields.

```ts
type AgentDefinition =
  | ConversationAgentDefinition
  | FlowAgentDefinition
  | HybridAgentDefinition;

interface AgentBaseDefinition {
  id: string;
  releaseName?: string;
  instructions: string;
  model: ModelRef;
  tools?: ToolDefinition[];
  policies?: PolicyDefinition[];
  handoffs?: HandoffDefinition[];
}

interface ConversationAgentDefinition extends AgentBaseDefinition {
  mode: 'conversation';
  routes?: RouteDefinition[];
}

interface FlowAgentDefinition extends AgentBaseDefinition {
  mode: 'flow';
  flows: [FlowDefinition, ...FlowDefinition[]];
  entryFlow: string;
}

interface HybridAgentDefinition extends AgentBaseDefinition {
  mode: 'hybrid';
  flows: [FlowDefinition, ...FlowDefinition[]];
  routes: [RouteDefinition, ...RouteDefinition[]];
  digression: {
    enabled: boolean;
    returnPolicy: 'resume' | 'reconsider';
  };
}
```

Do not retain ambiguous combinations such as flows plus routes plus experimental out-of-band control with runtime-derived precedence. If a backwards-compatible adapter is temporarily necessary, it should convert legacy config to the explicit union and emit diagnostics.

### 3.2 Compilation contract

```ts
interface CompileOptions {
  schemas: JsonSchemaCompiler;
  models: ModelRegistry;
  tools: ToolRegistry;
  strict: true;
}

type CompileResult =
  | { ok: true; agent: CompiledAgent }
  | { ok: false; diagnostics: readonly Diagnostic[] };

interface CompiledAgent {
  readonly id: string;
  readonly mode: 'conversation' | 'flow' | 'hybrid';
  readonly versionHash: string;
  readonly prompt: CompiledPrompt;
  readonly model: ResolvedModelPolicy;
  readonly tools: ReadonlyMap<string, CompiledTool>;
  readonly flows: ReadonlyMap<string, CompiledFlow>;
  readonly routes: readonly CompiledRoute[];
  readonly policyPlan: CompiledPolicyPlan;
  readonly capabilities: ReadonlySet<AgentCapability>;
}

interface Diagnostic {
  severity: 'error' | 'warning';
  code: string;
  path: readonly (string | number)[];
  message: string;
  remediation?: string;
}
```

Compilation must verify:

- IDs and cross-references;
- reachable flow nodes and valid terminal paths;
- schema dialect support and executable validation;
- route/flow ambiguity;
- handoff targets and oscillation limits;
- tool scope and effect class;
- policy ordering, buffering, timeouts, and channel compatibility;
- serializability of every checkpointed value;
- a stable canonical representation for `versionHash`.

The release hash should cover prompts, flow definitions, model policy, tool input/output schemas, policy plan, and pinned knowledge revision. Secrets and deployment-specific bindings remain outside it.

## 4. Explicit input provenance

### 4.1 Contract

```ts
type InputOrigin =
  | 'conversation_turn'
  | 'flow_start'
  | 'flow_resume'
  | 'signal'
  | 'scheduled_wake'
  | 'recovery';

type FlowRelation =
  | { kind: 'none' }
  | { kind: 'starts'; flowId: string }
  | { kind: 'answers'; flowId: string; nodeId: string }
  | { kind: 'in_flow_turn'; flowId: string };

interface InputEnvelope {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly origin: InputOrigin;
  readonly flowRelation: FlowRelation;
  readonly content: UserInputContent | SignalPayload | WakePayload;
  readonly receivedAt: number;
}
```

### 4.2 Digression decision

```text
MAY CHECK DIGRESSION(input, activeFlow, extraction):
  if input.origin is flow_start: return false
  if input.origin is flow_resume: return false
  if input.flowRelation is answers(activeFlow): return false
  if input.flowRelation is not in_flow_turn(activeFlow): return false
  if extraction advanced or schema is satisfied: return false
  return true
```

The immediate fix can add the envelope alongside current pending storage, then migrate consumers incrementally. The flow engine must not receive only a boolean.

### 4.3 Required regression table

| Case | Origin/relation | Expected |
| --- | --- | --- |
| Router enters flow from conversation | `conversation_turn` + `starts` | collect opening input; never digress |
| `kind: 'flow'` with initial input | `flow_start` + `starts` | collect opening input; never digress |
| User answers suspended collect | `flow_resume` + `answers` | extract answer; never digress |
| User corrects a collected field | `conversation_turn` + `in_flow_turn` | extraction gets first chance; overwrite value |
| User asks unrelated question mid-collect | `conversation_turn` + `in_flow_turn` | digress only after no extraction progress |
| Scheduled wake | `scheduled_wake` + explicit target | cannot be classified as user digression |

## 5. Output delivery and voice interruption

### 5.1 Separate proposals from committed transcript

```ts
interface OutputProposal {
  readonly turnId: string;
  readonly outputId: string;
  readonly channel: 'text' | 'voice' | 'native_realtime';
  readonly text: string;
  readonly final: boolean;
}

interface DeliveryAck {
  readonly outputId: string;
  /** UTF-16 index in the canonical text, monotonically non-decreasing. */
  readonly deliveredThrough: number;
  readonly at: number;
  readonly evidence: 'client_rendered' | 'tts_playhead' | 'provider_commit';
}

type DeliveryOutcome =
  | { kind: 'delivered'; deliveredThrough: number }
  | { kind: 'interrupted'; deliveredThrough: number; reason: string }
  | { kind: 'failed'; deliveredThrough: number; error: PublicError };
```

For browser text, the host can acknowledge each written stream chunk or the final rendered message. For TTS, the adapter maps the playback cursor to the canonical text span. For native realtime providers, the adapter maps provider conversation-item truncation/commit events to the same boundary.

### 5.2 Commit rule

```text
ON DELIVERY ACK(ack):
  assert ack.outputId matches active proposal
  assert ack.deliveredThrough >= prior deliveredThrough
  assert ack.deliveredThrough <= proposal.text.length
  persist delivery cursor if crossing configured checkpoint boundary
  emit output.delivered

ON INTERRUPTION(reason):
  abort generation, tool work that declares interruptible, and TTS playback
  committedText := proposal.text.slice(0, lastAck.deliveredThrough)
  append committedText to transcript if non-empty
  record generatedLength and deliveredLength in audit data
  terminate turn as interrupted
```

Never use a model-produced `truncateAt` as proof of delivery. Delivery evidence comes from the channel.

### 5.3 Channel contract

```ts
interface ConversationChannel {
  readonly capabilities: ReadonlySet<
    | 'incremental_text'
    | 'delivery_ack'
    | 'barge_in'
    | 'native_realtime'
  >;

  deliver(
    output: AsyncIterable<OutputProposal>,
    context: { signal: AbortSignal },
  ): AsyncIterable<DeliveryAck | ChannelSignal>;
}

type ChannelSignal =
  | { type: 'interrupted'; reason: string }
  | { type: 'false_interruption_cleared' }
  | { type: 'disconnected' };
```

`voiceMode` becomes unnecessary. Compile-time capability checks can reject an agent policy that requires delivery acknowledgement when the selected channel cannot provide it.

### 5.4 Latency budget

Record at least:

- end-of-user-turn to model request;
- model request to first token;
- first token to first TTS audio;
- interruption detection to playback stop;
- tool intent to result;
- output completion to terminal event.

Budgets are deployment decisions, but the core must expose the spans. A model supervisor per sentence is incompatible with a low-latency voice lane unless explicitly approved by the application.

## 6. One cancellation and terminal state machine

```ts
type TurnTerminal =
  | { status: 'completed'; reason: 'response' | 'flow_complete' | 'handoff' }
  | { status: 'suspended'; suspension: SuspensionDescriptor }
  | { status: 'interrupted'; deliveredThrough: number; reason: string }
  | { status: 'aborted'; reason: string }
  | { status: 'failed'; error: PublicError; retryable: boolean };

type TurnEvent =
  | { type: 'turn.started'; turnId: string }
  | { type: 'output.proposed'; output: OutputProposal }
  | { type: 'output.delivered'; ack: DeliveryAck }
  | { type: 'effect.changed'; effect: EffectRecord }
  | { type: 'turn.terminal'; turnId: string; terminal: TurnTerminal };
```

State transitions:

```text
created -> running
running -> completed | suspended | interrupted | aborted | failed
suspended -> running | aborted
terminal -> no transition
```

Implementation rules:

- `TurnHandle.cancel(reason)` only aborts the shared signal; it does not close the bus.
- The run owner catches the abort and calls one compare-and-set terminal transition.
- The persisted transition and terminal event use the same value.
- The bus closes only after the terminal event is accepted.
- A second terminal attempt is ignored or surfaced as an invariant violation; it cannot overwrite the first.
- Maintenance failures after terminal commit are separate jobs and cannot rewrite the turn outcome.

```ts
function createTurnHandle(owner: TurnOwner): TurnHandle {
  return {
    result: owner.result,
    events: owner.events,
    cancel: (reason = 'caller_cancelled') => owner.abort(reason),
  };
}

async function ownTurn(...): Promise<TurnTerminal> {
  let terminal: TurnTerminal;
  try {
    terminal = await executeTurn(sharedAbort.signal);
  } catch (error) {
    terminal = isAbort(error)
      ? { status: 'aborted', reason: abortReason(sharedAbort.signal) }
      : { status: 'failed', error: publicError(error), retryable: isRetryable(error) };
  }

  const committed = await lifecycle.commitTerminalOnce(turnId, terminal);
  events.emit({ type: 'turn.terminal', turnId, terminal: committed });
  events.close();
  return committed;
}
```

## 7. Effect semantics and uncertainty

### 7.1 Effect classes

```ts
type EffectClass =
  | { kind: 'read'; retry: 'safe' }
  | { kind: 'idempotent_write'; key: IdempotencyKeyFactory }
  | {
      kind: 'non_idempotent_write';
      retry: 'never_after_dispatch';
      reconcile: ReconcileHandler;
      compensate?: CompensationHandler;
    };

interface ToolDefinition<I, O> {
  name: string;
  input: StandardSchema<I>;
  output: StandardSchema<O>;
  effect: EffectClass;
  execute(input: I, context: ToolExecutionContext): Promise<O>;
}

interface ToolExecutionContext {
  effectId: string;
  idempotencyKey?: string;
  signal: AbortSignal;
  trace: TraceContext;
}
```

### 7.2 Journal states

```ts
type EffectStatus =
  | 'reserved'
  | 'dispatched'
  | 'committed'
  | 'failed_before_dispatch'
  | 'unknown'
  | 'compensated';

interface EffectRecord {
  effectId: string;
  callsite: string;
  tool: string;
  inputHash: string;
  class: EffectClass['kind'];
  status: EffectStatus;
  result?: unknown;
  externalReference?: string;
  error?: SerializedError;
}
```

### 7.3 Execution algorithm

```text
EXECUTE EFFECT(intent):
  existing := journal.find(effectId)
  if existing.status is committed: return existing.result
  if existing.status is unknown: return RECONCILE OR SUSPEND; never blind-retry

  validate tool input at runtime
  reserve effect record durably

  if idempotent_write:
    derive stable destination idempotency key
    mark dispatched
    call destination with key
    finalize committed

  if read:
    mark dispatched
    call destination
    finalize committed

  if non_idempotent_write:
    mark dispatched before call
    call destination
    if confirmation is persisted: finalize committed
    if process/reply uncertainty occurs: mark or recover as unknown
    run reconcile handler before any further action
```

For external writes, the strongest documented guarantee should be:

> Kuralle journals deterministic effect identities and replays committed results. Idempotent writes are safe across retries only when the destination enforces the supplied key. Non-idempotent writes enter an explicit uncertain state after an ambiguous failure and require reconciliation.

### 7.4 Parallel execution

Preserve Kuralle's existing safe default:

- serial unless `parallelSafe` is explicit;
- bounded concurrency;
- deterministic source-order result assembly;
- wait for started siblings before suspending;
- each sibling has an independently reserved effect identity.

## 8. Executable JSON Schema

```ts
interface JsonSchemaCompiler {
  compile<T = unknown>(
    schema: JsonSchema,
    options: { dialect?: string; path: string },
  ): CompiledSchema<T>;
}

interface CompiledSchema<T> {
  readonly modelSchema: JsonSchema;
  validate(value: unknown):
    | { ok: true; value: T }
    | { ok: false; issues: readonly ValidationIssue[] };
}
```

Production rehydration:

```text
REHYDRATE FLOW(definition):
  parse authoring document
  for each schema:
    compiled := schemaCompiler.compile(schema)
    if unsupported: reject definition with path-specific diagnostic
  compile graph and references
  return immutable CompiledFlow
```

The model-facing schema and runtime validator derive from the same source. A `validated: false` adapter may remain in an authoring preview package, but the runtime compiler must reject it.

Tests must include type, required-field, enum, nested-object, union/conditional, and unsupported-dialect cases. Each invalid value must fail before a flow transition or effect dispatch.

## 9. Portable host contract and Cloudflare specialization

The complete cross-cloud decision, provider matrix, and conformance plan are in [DEPLOYMENT-PORTABILITY.md](./DEPLOYMENT-PORTABILITY.md). This section records the kernel-facing contract and then specializes it for Cloudflare.

### 9.1 Semantic host profile

Reuse deployment artifacts' existing runtime capability preflight. A deployment profile must advertise, at minimum, an atomic conversation commit, fenced turn ownership, checkpointed continuation, durable event cursor, and one live HTTP transport. Agent/channel requirements may add WebSocket, realtime voice, delayed scheduling, or blob storage.

```ts
type FenceToken = string;

interface TurnLease {
  readonly ownerId: string;
  readonly fence: FenceToken;
  readonly signal: AbortSignal;
  renew(): Promise<void>;
  release(): Promise<void>;
}

interface ConversationRepository {
  load(key: ConversationKey): Promise<ConversationRecord | null>;
  commit(commit: ConversationCommit): Promise<
    | { kind: 'committed'; revision: number; eventCursor: string }
    | { kind: 'duplicate'; revision: number; eventCursor: string }
    | { kind: 'conflict'; actualRevision: number }
    | { kind: 'fence_rejected'; currentFence: FenceToken }
  >;
}

interface ConversationCommit {
  key: ConversationKey;
  commandId: string;
  expectedRevision: number;
  fence: FenceToken;
  snapshot: SerializedTurnSnapshot;
  transcript: readonly TranscriptAppend[];
  effects: readonly EffectJournalMutation[];
  events: readonly StoredTurnEvent[];
  outbox: readonly OutboxMessage[];
  terminal?: TurnTerminal;
}
```

The portable reference implementation uses PostgreSQL for this transaction and a Hono transport for HTTP/SSE/WebSocket. It runs unchanged as a Vercel Function plus worker, AWS Lambda/ECS service, Cloud Run service/worker, or Docker app/worker. Provider-native queues and workflow engines publish or wake serializable Kuralle continuations; they do not own Kuralle's business graph.

### 9.2 Portable host algorithm

```text
ON COMMAND(command):
  resolve thread-pinned agent artifact and host profile
  fail preflight if artifact requirements exceed host capabilities/limits
  acquire renewable turn lease with monotonically increasing fence
  if not acquired: return active-turn conflict or join existing command receipt
  load canonical conversation record
  if command id is already in inbox: return its committed receipt
  run kernel and external operations outside any storage transaction
  commit inbox + snapshot + transcript delivery + effect mutations
         + durable events + outbox rows atomically using lease fence
  publish volatile events as an optimization
  let outbox relay publish durable jobs/notifications at least once
  release lease

ON RECOVERY SCAN(candidate):
  acquire candidate's turn lease; multiple scanners may race safely
  reject stale checkpoints/release versions
  reconcile dispatched/unknown effects
  resume the serializable continuation with the new fence
```

The outbox closes the database-to-queue crash window. Consumers deduplicate with the outbox/command ID. It does not strengthen arbitrary external effects beyond their declared replay/idempotency class.

### 9.3 Continuation contract

```ts
interface ContinuationDescriptor {
  id: string;
  commandId: string;
  conversation: ConversationKey;
  releaseDigest: string;
  kind: 'turn' | 'resume' | 'wake' | 'reconcile' | 'maintenance';
  checkpointVersion: number;
  payload: JsonValue;
}

interface ContinuationPort {
  start(command: ContinuationDescriptor): Promise<ContinuationRef>;
  signal(command: SignalContinuation): Promise<void>;
  cancel(command: CancelContinuation): Promise<void>;
  inspect(ref: ContinuationRef): Promise<ContinuationStatus | null>;
}
```

Continuation state is serializable data, never a captured closure in the portable contract. Cloudflare fibers and AWS Lambda durable functions may expose callback-shaped APIs internally, but their adapters reconstruct the same descriptor/checkpoint and invoke the same kernel release.

### 9.4 Deployment profiles

| Profile | Lifecycle implementation | Primary use |
| --- | --- | --- |
| `cloudflare-actor` | `AIChatAgent`, Durable Object SQLite, fibers, alarms | Optimized text/voice edge host |
| `serverless-postgres` | Hono invocation, Postgres atomic commit/fence, queued continuation | Vercel and AWS Lambda text/webhook hosts |
| `container-postgres` | Hono app, Postgres atomic commit/fence, worker/outbox relay | ECS/Fargate, Cloud Run, Docker, long sockets/voice |

Capability preflight can certify subsets independently. A provider may support text/SSE before WebSocket or voice. Plan limits such as request/connection duration belong to deployed profile data rather than kernel constants.

### 9.5 Cloudflare host algorithm

Cloudflare primitives are current as of the audit date; exact SDK method signatures should be verified during implementation. The ownership and recovery shape below is the requirement.

```text
ON CHAT MESSAGE(message, options):
  command := map Cloudflare message to InputEnvelope
  fiberKey := "turn:" + command.idempotencyKey

  run/start fiber(fiberKey):
    load last kernel checkpoint from fiber snapshot / orchestration table
    run Kuralle kernel
    after each committed transition or effect:
      stash compact recovery checkpoint
    forward output proposals through AIChatAgent stream
    receive stream/channel delivery acknowledgements
    persist final kernel commit in same Durable Object domain
    return terminal outcome

ON FIBER RECOVERED(context):
  parse and validate checkpoint version
  reconcile every effect whose status is dispatched/unknown
  resume kernel from last committed transition
  return recovered terminal state
```

### 9.6 Cloudflare adapter sketch

```ts
import { AIChatAgent } from '@cloudflare/ai-chat';

interface FiberCheckpoint {
  version: 1;
  turnId: string;
  threadId: string;
  release: string;
  kernel: SerializedKernelSnapshot;
  activeEffects: readonly SerializedEffectRef[];
  delivery?: { outputId: string; deliveredThrough: number };
}

export abstract class KuralleCloudflareAgent<Env, State>
  extends AIChatAgent<Env, State> {
  protected abstract compiledAgent(): Promise<CompiledAgent>;
  protected abstract services(): Promise<KernelServices>;

  async onChatMessage(message: IncomingChatMessage, options: ChatOptions) {
    const command = toKernelCommand(message, options, this.messages);
    const key = `turn:${command.idempotencyKey}`;

    return this.runFiber(key, async (fiber) => {
      const agent = await this.compiledAgent();
      const services = await this.services();
      const host = createCloudflareKernelHost({
        chat: this,
        services,
        signal: fiber.signal,
        checkpoint: (value: FiberCheckpoint) => fiber.stash(value),
      });

      return runConversationKernel(agent, command, host);
    });
  }

  async onFiberRecovered(context: FiberRecoveryContext) {
    if (!context.name.startsWith('turn:')) return;

    const checkpoint = parseFiberCheckpoint(context.snapshot);
    const agent = await this.compiledAgent();
    const services = await this.services();
    const outcome = await recoverConversationKernel(agent, checkpoint, {
      chat: this,
      services,
      signal: context.signal,
      checkpoint: (next) => context.stash(next),
    });

    return toFiberRecoveryResult(outcome);
  }
}
```

### 9.7 Cloudflare storage ownership

| Data | Owner on Cloudflare |
| --- | --- |
| User/assistant chat messages | `AIChatAgent` message persistence |
| Resumable output stream | `AIChatAgent` |
| Fiber lifecycle/recovery metadata | Agents SDK fiber tables |
| Compact Kuralle checkpoint | Fiber snapshot or one Kuralle table in same DO SQLite |
| Domain effect journal | Kuralle table, keyed by deterministic effect ID |
| Long-term extracted memory | Explicit external/DO service, not transcript copy |
| Traces/evals | Sink/exporter; not a second runtime authority |

`BridgeSessionStore` should become a read-only transcript projection plus commit adapter, not a general session abstraction that suggests Kuralle also owns messages.

### 9.8 Universal and Cloudflare recovery tests

Inject eviction/crash at these boundaries:

1. before model request;
2. after first streamed delta, before any delivery ack;
3. after delivery ack, before transcript commit;
4. after effect reservation, before dispatch;
5. after external idempotent write, before journal finalization;
6. while suspended for approval;
7. after terminal commit, before terminal event/connection delivery.

For each boundary, assert eventual single terminal state, transcript truth, effect count, and recoverability without an incoming client connection.

The universal host suite additionally races duplicate inbound commands, two replicas, expired leases, multiple recovery sweepers, outbox publication, cursor reconnect, rolling deployment pins, and process termination. Cloudflare adds Durable Object eviction and resumable-chat assertions; portable hosts add database disconnect, queue redelivery, and container/function restart assertions.

## 10. Policy execution plan

```ts
interface CompiledPolicyPlan {
  inputBlocking: readonly BlockingPolicy[];
  toolAuthorization: readonly ToolPolicy[];
  outputStreaming: readonly DeterministicStreamingPolicy[];
  outputRelease: readonly BlockingReleasePolicy[];
  postflight: readonly AdvisoryPolicy[];
  properties: {
    buffersWholeTurn: boolean;
    modelCallsOnCriticalPath: number | 'unbounded';
    compatibleChannels: readonly ('text' | 'voice' | 'native_realtime')[];
  };
}

interface PolicyRuntimeConfig {
  timeoutMs: number;
  onTimeout: 'deny' | 'allow' | 'escalate';
  onError: 'deny' | 'allow' | 'escalate';
}
```

Compilation rules:

- deterministic authorization cannot fail open for a write effect;
- model policies must have finite timeouts;
- sentence-level model policies are rejected for voice by default;
- native realtime post-hoc checks are explicitly advisory;
- policy traces record decision, latency, version, and whether user-visible output had already been released.

## 11. Event transport

```ts
interface LiveEventHub<E> {
  publish(event: E): void;
  subscribe(options?: { from?: 'now' | 'buffer' }): AsyncIterable<E>;
  close(terminal: TurnTerminal): void;
}

interface DurableEventStore<E> {
  append(streamId: string, expectedRevision: number, events: readonly E[]): Promise<number>;
  read(streamId: string, afterRevision: number, limit: number): AsyncIterable<StoredEvent<E>>;
}
```

The live hub uses a bounded ring buffer. Slow-consumer behavior is explicit: backpressure, disconnect with cursor, or coalesce safe delta events. Durable replay comes from `DurableEventStore`; a new iterator does not replay an unbounded in-memory array from zero.

For token streams, coalescing adjacent text deltas is acceptable if offsets remain correct. Tool, control, delivery, and terminal events must never be dropped.

## 12. Kernel boundary and package shape

Recommended package responsibilities:

```text
@kuralle/kernel
  compiled IR, turn state machine, flow reducer, terminal algebra, events

@kuralle/model-ai-sdk
  AI SDK ModelTurnLoop, provider normalization, prompt cache integration

@kuralle/effects
  effect broker, journal contract, approval/signal primitives

@kuralle/policy
  policy compiler and standard deterministic policies

@kuralle/host-contract
  repository, fenced coordination, continuation and lifecycle ports
  universal adapter conformance and fault-injection suite

@kuralle/host-postgres
  atomic inbox/snapshot/journal/event/outbox commit, fences, continuation claims

@kuralle/host-hono
  portable Fetch/Hono HTTP, SSE, WebSocket, cursor resume and graceful shutdown

@kuralle/host-cloudflare
  AIChatAgent adapter, fibers, DO SQLite mappings, stream bridge

@kuralle/provider-vercel, @kuralle/provider-aws, @kuralle/provider-gcp
  small provider bindings and deployment templates around the shared host

@kuralle/channel-livekit (reference or separate repository)
  STT/TTS/realtime mapping, delivery acks, interruption protocol

@kuralle/memory, @kuralle/knowledge, @kuralle/skills
  optional services consumed through kernel ports

@kuralle/eval
  transcript/audio scenarios, mock systems, scorers, release comparisons
```

The kernel should depend only on schemas/types and injected ports. It should not import Cloudflare, AI SDK UI helpers, a database driver, TTS/STT, or a concrete memory system.

## 13. Immutable snapshots and commits

```ts
interface TurnSnapshot {
  readonly threadId: string;
  readonly turnId: string;
  readonly release: string;
  readonly activeAgentId: string;
  readonly activeFlow?: FlowCursor;
  readonly input?: InputEnvelope;
  readonly transcriptCursor: string;
  readonly state: Readonly<Record<string, JsonValue>>;
  readonly effectCursor: number;
  readonly revision: number;
  readonly fence: FenceToken;
}

interface KernelCommit {
  readonly commandId: string;
  readonly expectedRevision: number;
  readonly fence: FenceToken;
  readonly snapshot: TurnSnapshot;
  readonly transcriptAppends: readonly TranscriptAppend[];
  readonly effectMutations: readonly EffectJournalMutation[];
  readonly events: readonly TurnEvent[];
  readonly outbox: readonly OutboxMessage[];
  readonly terminal?: TurnTerminal;
}

interface KernelHost {
  commit(commit: KernelCommit): Promise<{ revision: number }>;
  effects: EffectBroker;
  model: ModelTurnLoop;
  policies: PolicyExecutor;
  clock: Clock;
  ids: IdSource;
}
```

The host implements the commit atomically in its canonical storage domain. Revision checks reject concurrent snapshots; the fence also rejects a delayed prior owner after lease takeover. The inbox's unique `commandId` makes repeat delivery return the existing receipt. Outbox rows are published at least once after commit. Conversation serialization remains a host policy, not a hidden global mutex in the kernel.

## 14. Evaluation contract

```ts
interface ConversationScenario {
  id: string;
  release: string;
  channel: 'text' | 'voice' | 'native_realtime';
  initialState: JsonValue;
  turns: readonly ScenarioTurn[];
  mockEffects: readonly MockEffectExpectation[];
  faultInjection?: readonly FaultPoint[];
  assertions: readonly ScenarioAssertion[];
}

type ScenarioAssertion =
  | { kind: 'task_outcome'; expected: JsonValue }
  | { kind: 'tool_sequence'; expected: readonly string[] }
  | { kind: 'policy'; rule: string; expected: 'allow' | 'deny' }
  | { kind: 'transcript'; predicate: TranscriptPredicate }
  | { kind: 'max_latency'; metric: LatencyMetric; milliseconds: number }
  | { kind: 'effect_count'; effect: string; count: number }
  | { kind: 'terminal'; status: TurnTerminal['status'] };
```

Minimum release suites:

- routing and handoff ambiguity;
- every flow entry/resume/digression path;
- transaction success, rejection, correction, approval, timeout, and compensation;
- prompt injection against tool authorization;
- provider/tool/model errors at each step;
- duplicate inbound delivery and external idempotency;
- cancellation and reconnect;
- voice barge-in, false interruption, partial transcript, background noise, and long tool calls;
- Cloudflare eviction at each recovery boundary;
- latency and token/cost regression.

Promote redacted production failures to scenarios. Compare candidate and current release hashes on the same scenario set before rollout.

## 15. Migration plan

Each slice is independently shippable and should be merged only with its acceptance tests.

### Slice 0 — correct public truth

1. Add the headless flow-start regression to core.
2. Replace exactly-once wording with the qualified replay guarantee.
3. Mark `voiceMode` and `truncateAt` deprecated or experimental.
4. Reject `validated: false` schemas in production stored-flow execution.

**Acceptance:** no public claim exceeds tested behavior; the known headless opener failure is red in the core suite before the fix.

### Slice 1 — input envelope

1. Create `InputEnvelope` and classify every `openRun` input.
2. Pass it beside legacy fields through `RunContext`.
3. Change digression logic to use `flowRelation`.
4. Remove pending-location inference after all consumers migrate.

**Acceptance:** the six-case provenance table passes on in-memory and durable stores.

### Slice 2 — terminal state machine

1. Introduce `TurnTerminal` and `commitTerminalOnce`.
2. Change `cancel()` to request-only.
3. Emit terminal event before stream close.
4. Map every thrown/aborted/suspended path to one persisted terminal.

**Acceptance:** promise, stream, run state, and trace report the same outcome under cancellation races.

### Slice 3 — real schema compilation and compiled agents

1. Introduce the JSON Schema compiler port and Ajv implementation.
2. Build `compileAgent` diagnostics around current definitions.
3. Run current runtime from `CompiledAgent` via an adapter.
4. Pin version hashes in run state and traces.

**Acceptance:** no raw/invalid authoring definition reaches execution; golden behavior remains stable.

### Slice 4 — output delivery protocol

1. Add proposed/delivered events and delivery cursor.
2. Make text transport acknowledge writes.
3. Build one reference TTS/LiveKit adapter.
4. Persist only delivered output; remove `truncateAt`.

**Acceptance:** interruption at every character/chunk boundary produces exactly the heard transcript and a terminal `interrupted` result.

### Slice 5 — effect uncertainty

1. Require effect class on new tools; adapt legacy tools conservatively.
2. Add `dispatched` and `unknown` states.
3. Require destination idempotency for `idempotent_write`.
4. Add reconcile/compensate hooks and operator-visible suspension.

**Acceptance:** fault injection after destination commit never causes an unqualified blind retry.

### Slice 6 — Cloudflare fibers

1. Wrap each turn in a named/idempotent fiber.
2. Stash compact kernel checkpoints.
3. Implement recovery and reconciliation through `onFiberRecovered`.
4. Retire adapter-specific sweepers where fibers own lifecycle.
5. Reduce `BridgeSessionStore` to the single-authority projection.

**Acceptance:** eviction suite passes; background recovery works without a reconnect; fiber and Kuralle terminal states converge.

### Slice 6A — portable fenced host

1. Extend the Postgres turn coordinator with monotonically increasing fencing tokens.
2. Implement one atomic Postgres conversation commit across inbox, snapshot, effect journal, durable events, and outbox.
3. Replace singleton-sweeper correctness with per-run fenced claims.
4. Persist versioned continuation descriptors and add an outbox relay/worker.
5. Make Hono reconnect from durable event cursors and drain safely on termination.

**Acceptance:** the same compiled agent passes duplicate-command, two-replica, stale-owner, commit-failure, outbox-crash, cursor-reconnect, multiple-sweeper, and kill/restart tests.

### Slice 6B — provider deployment kits

1. Ship a Vercel Function/SSE template with Postgres and optional Queues/Workflow adapters.
2. Ship AWS Lambda streaming and ECS/Fargate templates with SQS and an optional Lambda-durable adapter.
3. Ship Cloud Run service/worker templates with Cloud Tasks and optional Workflows adapters.
4. Ship a Docker Compose reference with API, worker, migrations, health/readiness, backup, and shutdown guidance.

**Acceptance:** certified text profiles produce identical terminal, transcript, effect, replay, and release-pinning behavior; unsupported WebSocket/voice capabilities fail preflight.

### Slice 7 — bounded events and behavioral release gates

1. Replace unbounded `TurnHandle` storage with bounded live fan-out.
2. Use durable cursors for reconnect/replay.
3. Expand `@kuralle/eval` to multi-turn and voice scenarios.
4. Make release comparison mandatory in CI.

**Acceptance:** long streams remain memory-bounded and candidate releases cannot ship with a behavioral regression.

### Slice 8 — public API pruning

1. Move optional services out of kernel exports.
2. Remove legacy config inference and deprecated voice fields.
3. Split `Runtime` orchestration into compiler, kernel, host, and maintenance modules.
4. Publish a focused vNext migration guide.

**Acceptance:** a minimal text agent imports only kernel plus one model adapter; a Cloudflare voice agent adds host and channel packages without alternate runtime paths.

## 16. Definition of done

Kuralle is ready to serve as the core of a self-hostable Dograh alternative when all of the following are mechanically true:

- agent definitions compile to a pinned immutable release;
- flow inputs cannot be misclassified by storage location;
- every executable schema validates at runtime;
- transcript history equals delivered user-visible content;
- all observers agree on one terminal outcome;
- write effects state their replay/idempotency semantics;
- uncertain external effects stop for reconciliation instead of blind retry;
- each host owns one transcript, connection projection, fenced turn lifecycle, and atomic persistence domain;
- Cloudflare owns its optimized transcript, connection, and fiber lifecycle without changing kernel semantics;
- the Postgres/Hono reference host passes the same semantic suite on Vercel, AWS, Cloud Run, and Docker;
- stale owners and duplicate commands cannot produce canonical writes or duplicate logical turns;
- queue publication is outbox-backed and every consumer is idempotent;
- continuation checkpoints are serializable, versioned, and pinned to the agent release;
- recovery is tested under actual lifecycle fault boundaries;
- event memory is bounded;
- multi-turn and voice scenario gates run for every release;
- the framework makes no product claim that relies on an adapter contract it cannot enforce.
