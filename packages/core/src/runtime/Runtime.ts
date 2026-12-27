import { UncertainEffectError } from '../tools/effect/errors.js';
import { admitInput, announceInputBlock, applyPostTurnPolicies } from './policies/agentTurn.js';
import type { LanguageModel, ModelMessage, TelemetryOptions, TranscriptionModel } from 'ai';
import type { UserInputContent } from './userInput.js';
import type { Session, ToolCallRecord } from '../types/session.js';
import type { SessionEventLog } from '../events/SessionEventLog.js';
import { StaleWriteError, type SessionStore } from '../session/SessionStore.js';
import type { AuditListOptions, ConversationAuditEntry } from '../audit/types.js';
import { filterAuditEntries } from '../audit/filterAuditEntries.js';
import type { AgentConfig } from '../types/agentConfig.js';
import type { ChannelDriver, TurnResult } from '../types/channel.js';
import type { Hooks } from '../types/hooks.js';
import type { AnyTool } from '../types/effectTool.js';
import type { StreamPart, TurnHandle } from '../types/stream.js';
import type { InterruptRequest, RunState, SignalDelivery, StepRecord } from './durable/types.js';
import type { ResolvedSelection } from '../types/selection.js';
import type { DeploymentTraceContext, AgentSpan, AgentTrace } from '../types/trace.js';
import { MemoryStore } from '../session/stores/MemoryStore.js';
import { TextDriver } from './channels/TextDriver.js';
import { emitTextMessage } from './channels/textBlocks.js';
import { contextFromSnapshot } from './ctx.js';
import { createEventBus, createTurnHandle } from '../events/TurnHandle.js';
import { scrubSecrets } from '../events/scrubSecrets.js';
import { CoreToolExecutor } from '../tools/effect/index.js';
import { buildAgentToolSurface } from './buildAgentToolSurface.js';
import { createNoSkillsGetSkill } from '../skills/skillHandle.js';
import { restoreLiveSkillCatalog } from '../skills/liveSkillCatalog.js';
import { readResolvedSkillsCache, mergeResolvedSkills } from '../skills/resolvedSkillsState.js';
import { hostLoop, type HostLoopResult } from './hostLoop.js';
import { isHandoffResult } from '../tools/handoff.js';
import { isHandoffOscillating } from './handoffOscillation.js';
import { applyHandoffContinuation } from './handoffContinuation.js';
import { isDegradableRuntimeError, SAFE_DEGRADED_MESSAGE } from './degrade.js';
import type { classifyHostTarget } from './select.js';
import { openRun, resolveRunStore, unfinishedTool, type OpenRunResult } from './openRun.js';
import {
  applyTurnCorrection,
  completeDelivery,
  moveLastTurn,
  openLastTurn,
  type TurnCorrection,
} from './lastTurn.js';
import { rejectSystemRoleInCallerMessages } from './stripSystemRoleMessages.js';
import { buildProcedureTools, renderProcedureCatalog } from '../harness/procedure.js';
import { closeRun } from './closeRun.js';
import { RunNotFoundError, type RunStore } from './durable/RunStore.js';
import { loadRecordedSteps } from './durable/replay.js';
import { DEFAULT_RUN_LEASE_TTL_MS, transferRunLease, wrapWithRunLease } from './durable/runLease.js';
import { saveUnsettledWork, settleDecisions } from './durable/decisions.js';
import type { ConfirmationCheck } from '../harness/confirmation.js';
import { isControlFlowSignal } from './controlFlowSignal.js';
import { resolveAgentPolicies } from './policies/resolvePolicies.js';
import type { KnowledgeProviderConfig } from '../types/knowledge.js';
import {
  buildAutoRetrieveProvider,
  buildKnowledgeProvider,
  buildMemoryService,
} from './grounding/index.js';
import type { KnowledgeProvider } from './KnowledgeProvider.js';
import type { PersistentMemoryStore } from '../memory/blocks/types.js';
import { validateExtractorList } from '../memory/extract/defineExtractor.js';
import { resolveExtractionConfig } from '../memory/extract/trigger.js';
import { resolveExtractedValueStore } from '../memory/extract/resolveExtractedValueStore.js';
import { extractionSucceeded } from '../memory/extract/runExtraction.js';
import { runExtractors } from '../memory/extract/runExtractors.js';
import type { ExtractedValueStore } from '../memory/extract/store.js';
import type { Extractor } from '../memory/extract/types.js';
import { TurnCoordinator } from './TurnCoordinator.js';
import { compactMessages, type CompactionConfig } from './compaction.js';
import {
  readLastPromptTokens,
  readCumulativeUsage,
  computeTurnTraceUsage,
  resetTurnPeakPromptTokens,
} from './turnTokenUsage.js';
import { isContextOverflowError } from './contextOverflow.js';
import type { RunContext } from '../types/run-context.js';
import type {
  EscalationConfig,
  EscalationMessage,
  EscalationMessageContext,
  EscalationOutcome,
  EscalationReason,
} from '../escalation/types.js';
import { buildEscalationRequest, recordEscalationOutcome } from '../escalation/escalation.js';
import type { WakeOptions } from '../scheduler/index.js';
import type { HandoffInputFilter } from './handoffFilters.js';
import { runOnce as recordRunOnce, TraceRecorder } from './TraceRecorder.js';
import {
  ensureAiSdkTelemetryRegistered,
  resolveAiSdkTelemetryOptions,
  type AiSdkTelemetryConfig,
} from '../telemetry/aiSdkOtel.js';
import { MemoryTraceStore } from '../tracing/MemoryTraceStore.js';
import { mutateSessionWithRetry } from '../session/utils.js';
import { isTraceStore, type TraceSink, type TraceStore } from '../tracing/TraceStore.js';
import { runHookSafely } from './runHookSafely.js';
import { addSystemNote, readSystemNote, removeSystemNote } from './systemNotes.js';
import { renderSkillCatalogPrompt, SKILL_CATALOG_NOTE_TAG } from '../skills/skillCatalog.js';
import { needsApprovalPolicy, composePolicies, type Policy } from './policies/toolPolicy.js';
import { skillRestrictionPolicy, type SkillActivation } from '../skills/skillActivation.js';
import { withInternalState } from './internalRunState.js';

/**
 * Emitted when handing off to a human, no assistant text was already streamed, and neither the
 * agent, the escalation handler, nor `escalation.handoffMessage` supplied a message.
 */
export const HANDOFF_TO_HUMAN_MESSAGE =
  "I'm bringing a colleague into this — they'll pick it up from here.";

/** Default for `escalation.heldForHumanMessage`: sent on each turn while a human holds the run. */
export const HELD_FOR_HUMAN_MESSAGE =
  "A colleague is already handling this — I'll pick it back up as soon as they're done.";

export interface TracingConfig {
  enabled?: boolean;
  store?: TraceStore;
  sinks?: TraceSink[];
  redact?: (span: AgentSpan) => AgentSpan | null;
  sampling?: number | ((context: { sessionId: string; input?: unknown }) => boolean);
}

export interface HarnessConfig {
  coordinator?: TurnCoordinator;
  /** Version of the agents, recorded in the trace of every run. `RunOptions.deployment` wins. */
  deployment?: DeploymentTraceContext;
  agents: AgentConfig[];
  defaultAgentId: string;
  driver?: ChannelDriver;
  sessionStore?: SessionStore;
  defaultModel?: LanguageModel;
  maxHandoffs?: number;
  terminalHandoffTargets?: string[];
  hooks?: Hooks;
  hostClassify?: typeof classifyHostTarget;
  /**
   * Decides whether a reply confirms an action with `requiresConfirmation`. The default asks the
   * agent's control model.
   */
  confirmationCheck?: ConfirmationCheck;
  tools?: Record<string, AnyTool>;
  knowledge?: KnowledgeProviderConfig;
  defaultWorkingMemoryStore?: PersistentMemoryStore;
  extractedValueStore?: ExtractedValueStore;
  transcriptionModel?: TranscriptionModel;
  compaction?: CompactionConfig;
  escalation?: EscalationConfig;
  handoffInputFilter?: HandoffInputFilter;
  /** Silent handoff (default `true`): target receives a continuation directive. */
  silentHandoff?: boolean;
  policy?: Policy;
  tracing?: TracingConfig;
  aiSdkTelemetry?: AiSdkTelemetryConfig | boolean;
  runStore?: RunStore;
  /**
   * How long a run stays claimed by this process after its last renewal (default 30 seconds). The
   * lease is renewed about every third of this time while a turn runs, so `recoverOrphanedRuns`
   * only takes a run whose process stopped.
   */
  runLeaseTtlMs?: number;
  eventLog?: SessionEventLog;
}

export interface RunOptions {
  sessionId?: string;
  input?: UserInputContent;
  selection?: ResolvedSelection;
  wake?: WakeOptions;
  userId?: string;
  agentId?: string;
  seedMessages?: ModelMessage[];
  historyDelta?: ModelMessage[];
  callerInstructions?: string;
  driver?: ChannelDriver;
  runId?: string;
  signalDelivery?: SignalDelivery;
  idempotencyKey?: string;
  /** Your name for this turn. Pass the same one to `correctTurn` when the user got less of the reply. */
  turnId?: string;
  supersedes?: string;
  abortSignal?: AbortSignal;
  deployment?: DeploymentTraceContext;
}

export interface RunHandle {
  runId: string;
  sessionId: string;
  status: RunState['status'];
  activeAgentId: string;
  waitingFor?: InterruptRequest;
  createdAt: number;
  updatedAt: number;
}

export class Runtime {
  private readonly agentsById: Map<string, AgentConfig>;
  private readonly sessionStore: SessionStore;
  private readonly defaultModel?: LanguageModel;
  private readonly maxHandoffs: number;
  private readonly terminalHandoffTargets: Set<string>;
  private readonly hooks?: Hooks;
  private readonly telemetry?: TelemetryOptions;
  private readonly coordinator: TurnCoordinator;
  private readonly traceStore?: TraceStore;
  private readonly traceSinks: TraceSink[];
  private readonly pendingTraceWrites = new Set<Promise<void>>();
  private readonly pendingExtractions = new Set<Promise<void>>();
  private readonly extractedValueStore: ExtractedValueStore;
  private readonly runStoreOverride?: RunStore;
  private readonly leaseHolder = globalThis.crypto.randomUUID();
  private readonly leaseTtlMs: number;

  constructor(private readonly config: HarnessConfig) {
    this.coordinator = config.coordinator ?? new TurnCoordinator();
    this.agentsById = indexAgents(config.agents);
    for (const agent of this.agentsById.values()) {
      if (agent.memory?.extract) validateExtractorList(agent.memory.extract);
    }
    this.sessionStore = config.sessionStore ?? new MemoryStore();
    this.defaultModel = config.defaultModel;
    this.maxHandoffs = config.maxHandoffs ?? 5;
    this.terminalHandoffTargets = new Set(config.terminalHandoffTargets ?? ['human']);
    this.hooks = config.hooks;
    const configuredSinks = config.tracing?.sinks ?? [];
    const configuredStore = config.tracing?.store ?? configuredSinks.find(isTraceStore);
    this.traceStore =
      config.tracing?.enabled === false
        ? undefined
        : (configuredStore ?? new MemoryTraceStore());
    this.traceSinks = this.traceStore
      ? [this.traceStore, ...configuredSinks.filter((sink) => sink !== this.traceStore)]
      : [];
    this.extractedValueStore = resolveExtractedValueStore(config.extractedValueStore);
    if (!config.extractedValueStore && persistsExtractedValues(this.agentsById.values())) {
      console.warn(
        '[Kuralle] memory.extract is saving to InMemoryExtractedValueStore, so extracted memory is ' +
          'lost when this process restarts. Pass `extractedValueStore` to createRuntime to keep it.',
      );
    }
    this.runStoreOverride = config.runStore;
    this.leaseTtlMs = config.runLeaseTtlMs ?? DEFAULT_RUN_LEASE_TTL_MS;
    if (!Number.isFinite(this.leaseTtlMs) || this.leaseTtlMs <= 0) {
      throw new Error(`runLeaseTtlMs must be a positive number, got ${config.runLeaseTtlMs}`);
    }
    ensureAiSdkTelemetryRegistered(config.aiSdkTelemetry);
    this.telemetry = resolveAiSdkTelemetryOptions(config.aiSdkTelemetry, 'kuralle.run');
  }

  private runStoreFor(sessionId: string): RunStore {
    return resolveRunStore(this.sessionStore, sessionId, this.runStoreOverride);
  }

  run(opts: RunOptions): TurnHandle {
    if (opts.wake && opts.input !== undefined) {
      throw new Error('RunOptions.wake and RunOptions.input are mutually exclusive');
    }
    const sessionId = opts.sessionId || globalThis.crypto.randomUUID();
    const recorder = this.shouldTrace(sessionId, opts.input)
      ? new TraceRecorder({
          sessionId,
          agentId: opts.agentId ?? this.config.defaultAgentId,
          deployment: opts.deployment ?? this.config.deployment,
          onSpan: (span) => this.writeSpan(span),
        })
      : undefined;

    const bus = createEventBus();
    const abortController = new AbortController();
    const cancel = () => abortController.abort(opts.abortSignal?.reason);
    if (opts.abortSignal?.aborted) cancel();
    else opts.abortSignal?.addEventListener('abort', cancel, { once: true });

    const unregister = this.coordinator.register(sessionId, opts, abortController);
    let settleRunId!: (id: string) => void;
    let failRunId!: (error: unknown) => void;
    let runIdSettled = false;
    const runIdPromise = new Promise<string>((resolve, reject) => {
      settleRunId = (id: string) => {
        if (runIdSettled) return;
        runIdSettled = true;
        resolve(id);
      };
      failRunId = (error: unknown) => {
        if (runIdSettled) return;
        runIdSettled = true;
        reject(error);
      };
    });
    void runIdPromise.catch(() => undefined);

    const addressedRunId = opts.signalDelivery?.runId ?? opts.runId;
    const withConversationLock = <T>(work: () => Promise<T>): Promise<T> =>
      this.withConversationLock(sessionId, addressedRunId ?? sessionId, work);

    const execute = async (opened: OpenRunResult, unleasedStore: RunStore): Promise<TurnResult> => {
      let runCtx!: RunContext;
      /** Messages the user can read. A cancelled message is taken back, so it does not count. */
      const shownMessageIds = new Set<string>();
      const announcedHandoffs = new Set<string>();
      const announcedErrors = new Set<string>();

      const emit = (part: StreamPart) => {
        if (abortController.signal.aborted && part.channel === 'client' && part.type !== 'done') {
          return;
        }
        if (part.type === 'error') {
          if (announcedErrors.has(part.payload.error)) return;
          announcedErrors.add(part.payload.error);
        }
        if (part.type === 'text-delta' && part.payload.delta.trim()) shownMessageIds.add(part.payload.id);
        if (part.type === 'text-cancel') shownMessageIds.delete(part.payload.id);
        if (part.type === 'handoff') announcedHandoffs.add(part.payload.targetAgent);
        recorder?.record(part);
        if (part.type === 'done') this.flushTraceSinks();
        bus.emit(part);
        const pendingLog = this.config.eventLog?.append(
          sessionId,
          [scrubSecrets(part)],
          opened.runState.runId,
        );
        if (pendingLog) void pendingLog.catch(() => undefined);
        void runHookSafely('onStreamPart', () => this.hooks?.onStreamPart?.(runCtx, part));
      };

      const turnMessageBaseline = opened.runState.messages.length;
      /** The last message from before this turn's reply. A wake adds none, so it may be an old reply. */
      let messageBeforeReply = opened.runState.messages.at(-1);
      const replyText = () =>
        runCtx.runState.messages.at(-1) === messageBeforeReply
          ? ''
          : collectAssistantText(runCtx.runState.messages);
      /** Call after the transcript is rewritten in the middle of a turn, before its reply. */
      const transcriptRewritten = () => {
        const { messages, pendingDelivery } = runCtx.runState;
        messageBeforeReply = messages.at(-1);
        if (pendingDelivery) pendingDelivery.messageCount = messages.length;
      };
      const auditBaseline = opened.session.metadata?.audit?.length ?? 0;
      recorder?.setInitiatingAgent(opened.agent.id, opened.acceptedInput);

      const knowledgeProvider = this.config.knowledge
        ? buildKnowledgeProvider(this.config.knowledge)
        : undefined;
      const freshRunState = opened.runState;
      const steps = opened.newRun
        ? []
        : await loadRecordedSteps(opened.runStore, freshRunState.runId);

      if (
        opts.signalDelivery &&
        !steps.some((step) => step.signalId === opts.signalDelivery!.signalId)
      ) {
        const waitingFor = freshRunState.waitingFor;
        if (
          !waitingFor ||
          waitingFor.signalName !== opts.signalDelivery.name ||
          waitingFor.requestId !== opts.signalDelivery.requestId
        ) {
          throw new Error(
            `Signal ${opts.signalDelivery.name}/${opts.signalDelivery.requestId} does not match waitingFor ` +
              `${waitingFor ? `${waitingFor.signalName}/${waitingFor.requestId}` : 'none'}`,
          );
        }
      }

      const usageBaseline = readCumulativeUsage(freshRunState.state);
      resetTurnPeakPromptTokens(freshRunState.state);
      // A turn that continues an interrupted wake has no `opts.wake`; the run remembers it.
      const wake = opts.wake ?? freshRunState.wake;
      const heldForHuman = freshRunState.status === 'paused' && !freshRunState.waitingFor;

      const skillActivations: SkillActivation[] = [];
      const openingModel = opened.agent.model ?? this.defaultModel;
      if (!openingModel) {
        throw new Error('Runtime requires agent.model or config.defaultModel');
      }

      runCtx = contextFromSnapshot({
        policy: needsApprovalPolicy,
        skillActivations,
        session: opened.session,
        runState: freshRunState,
        runStore: opened.runStore,
        steps,
        toolExecutor: new CoreToolExecutor({ tools: {}, agentId: opened.agent.id }),
        model: openingModel,
        controlModel: opened.agent.controlModel ?? openingModel,
        abortSignal: abortController.signal,
        emit,
        signalDelivery: opts.signalDelivery,
        telemetry: this.telemetry,
        wake,
        confirmationCheck: this.config.confirmationCheck,
      });
      runCtx.retrievalCache = knowledgeProvider?.createSessionCache();

      let activeAgent = await this.bindAgentSurface({
        agent: opened.agent,
        runCtx,
        knowledgeProvider,
        recorder,
        emit,
        isHandoff: false,
      });

      let blocked = opened.blocked;
      let waitsAgain = false;
      if (!blocked) {
        try {
          await runCtx.resumePendingInterrupt();
        } catch (error) {
          if (!isControlFlowSignal(error)) throw error;
          waitsAgain = true;
        }
        // What led up to the approval belongs to the turn that asked for it.
        if (opts.signalDelivery) openLastTurn(runCtx.runState, opts.turnId, false);
      }
      await runHookSafely('onStart', () => this.hooks?.onStart?.(runCtx));

      if (wake) {
        emit({ channel: 'internal', type: 'wake', payload: { reason: wake.reason } });
      }

      const driver = opts.driver ?? this.config.driver ?? new TextDriver();
      let loopResult: HostLoopResult = { kind: 'turnComplete' };
      let handoffCount = 0;
      let ended = false;
      let endReason: string | undefined;
      let overflowRetried = false;
      let completed = false;

      try {
        if (opened.continuesTurn) assertNoUncertainTool(steps, runCtx);
        if (blocked) {
          announceInputBlock(runCtx, blocked);
        } else if (waitsAgain) {
          loopResult = { kind: 'paused' };
        } else if (heldForHuman) {
          const message = await resolveEscalationMessage(
            this.config.escalation?.heldForHumanMessage,
            HELD_FOR_HUMAN_MESSAGE,
            { session: runCtx.session, runState: runCtx.runState },
          );
          emitTextMessage(emit, message);
          runCtx.runState.messages = [
            ...runCtx.runState.messages,
            { role: 'assistant', content: message },
          ];
          await runCtx.runStore.putRunState(runCtx.runState);
          loopResult = { kind: 'ended', reason: 'held_for_human' };
        } else {
          turnLoop: for (;;) {
            try {
              loopResult = await hostLoop({
                agent: activeAgent,
                run: runCtx.runState,
                driver,
                ctx: runCtx,
                classify: this.config.hostClassify,
              });
            } catch (error) {
              if (!overflowRetried && this.config.compaction && isContextOverflowError(error)) {
                overflowRetried = true;
                await this.recoverFromOverflow(runCtx, activeAgent, emit);
                transcriptRewritten();
                continue turnLoop;
              }
              throw error;
            }

            if (loopResult.kind === 'handoff') {
              const { toolMessages = [] } = loopResult;
              if (this.terminalHandoffTargets.has(loopResult.to)) {
                if (!announcedHandoffs.has(loopResult.to)) {
                  emit({
                    channel: 'internal',
                    type: 'handoff',
                    payload: { targetAgent: loopResult.to, reason: loopResult.reason },
                  });
                }
                opened.session.handoffHistory.push({
                  from: runCtx.runState.activeAgentId,
                  to: loopResult.to,
                  reason: loopResult.reason ?? 'handoff',
                  timestamp: new Date(),
                });
                runCtx.runState.status = 'paused';
                runCtx.runState.messages = [...runCtx.runState.messages, ...toolMessages];
                settleDecisions(runCtx.runState);
                await runCtx.runStore.putRunState(runCtx.runState);
                const outcome = await this.dispatchEscalation(
                  runCtx,
                  activeAgent,
                  { reason: loopResult.reason ?? 'handoff_to_human', category: loopResult.category },
                  emit,
                );
                // A message written for this handoff is always sent, once the output guards accept
                // what the agent wrote. The configured text only fills silence, so it is skipped
                // when the user already read something.
                let message =
                  (await guardHandoffMessage(
                    runCtx,
                    loopResult.userMessage,
                    loopResult.toolCallsMade,
                  )) || outcome?.userMessage?.trim();
                if (!message && shownMessageIds.size === 0) {
                  message = await resolveEscalationMessage(
                    this.config.escalation?.handoffMessage,
                    HANDOFF_TO_HUMAN_MESSAGE,
                    {
                      session: runCtx.session,
                      runState: runCtx.runState,
                      reason: loopResult.reason,
                    },
                  );
                }
                if (message) {
                  emitTextMessage(emit, message);
                  // One reply, even when a validator spoke first: `result.text` returns all of it.
                  const { spokenText } = loopResult;
                  const { messages } = runCtx.runState;
                  runCtx.runState.messages = [
                    ...(spokenText ? messages.slice(0, -1) : messages),
                    {
                      role: 'assistant',
                      content: spokenText ? `${spokenText}\n\n${message}` : message,
                    },
                  ];
                  await runCtx.runStore.putRunState(runCtx.runState);
                }
                break;
              }

              handoffCount += 1;
              if (handoffCount > this.maxHandoffs) {
                throw new Error(`maxHandoffs exceeded (${this.maxHandoffs})`);
              }
              if (
                isHandoffOscillating(
                  opened.session.handoffHistory,
                  runCtx.runState.activeAgentId,
                  loopResult.to,
                  this.maxHandoffs + 1,
                )
              ) {
                throw new Error(
                  `Handoff oscillation detected between "${runCtx.runState.activeAgentId}" and "${loopResult.to}"`,
                );
              }

              const target = this.agentsById.get(loopResult.to);
              if (!target) {
                throw new Error(`Handoff target agent not found: ${loopResult.to}`);
              }

              opened.session.handoffHistory.push({
                from: runCtx.runState.activeAgentId,
                to: loopResult.to,
                reason: loopResult.reason ?? 'handoff',
                timestamp: new Date(),
              });

              const handoffTarget = loopResult.to;
              const routeFilter = activeAgent.routes?.find(
                (r) => r.agent === handoffTarget,
              )?.filter;
              const inputFilter = routeFilter ?? this.config.handoffInputFilter;
              let received = [...runCtx.runState.messages, ...toolMessages];
              if (inputFilter) {
                const filtered = await inputFilter({
                  messages: received,
                  workingMemory: runCtx.session.workingMemory,
                  sourceAgentId: runCtx.runState.activeAgentId,
                  targetAgentId: loopResult.to,
                  reason: loopResult.reason,
                });
                received = filtered.messages;
                runCtx.session.workingMemory = filtered.workingMemory;
              }
              const unfiltered = runCtx.runState.messages;
              runCtx.runState.messages = received;
              if (inputFilter) {
                transcriptRewritten();
                moveLastTurn(runCtx.runState, unfiltered);
              }

              runCtx.runState.activeAgentId = loopResult.to;
              settleDecisions(runCtx.runState);
              if (opened.hasInput) {
                const unscreened = [...runCtx.runState.messages];
                blocked = await admitInput(
                  target,
                  runCtx.session,
                  runCtx.runState.messages,
                  runCtx.abortSignal,
                  runCtx.telemetry,
                );
                if (blocked) {
                  moveLastTurn(runCtx.runState, unscreened);
                  announceInputBlock(runCtx, blocked);
                  break;
                }
              }

              activeAgent = await this.bindAgentSurface({
                agent: target,
                runCtx,
                knowledgeProvider,
                recorder,
                emit,
                isHandoff: true,
              });
              await runCtx.runStore.putRunState(runCtx.runState);
              continue;
            }

            if (loopResult.kind === 'ended') {
              ended = true;
              endReason = loopResult.reason;
            }
            break;
          }

          abortController.signal.throwIfAborted();
        }

        // Before compaction: the reply exists now, so a failure there must not make a retry
        // answer again. An input blocked at opening was never accepted as a delivery.
        completed = !abortController.signal.aborted;
        if (!opened.blocked && completed) completeDelivery(runCtx.runState, replyText());
        if (!blocked && !heldForHuman) {
          await this.applyCompaction(runCtx, activeAgent, emit, false);
        }
      } catch (error) {
        if (error instanceof UncertainEffectError) runCtx.runState.status = 'error';
        await runHookSafely('onError', () => this.hooks?.onError?.(runCtx, error as Error));
        if (!abortController.signal.aborted && isDegradableRuntimeError(error)) {
          const message = error instanceof Error ? error.message : String(error);
          emit({ channel: 'client', type: 'error', payload: { error: message } });
          emitTextMessage(emit, SAFE_DEGRADED_MESSAGE);
          runCtx.runState.messages = [
            ...runCtx.runState.messages,
            { role: 'assistant', content: SAFE_DEGRADED_MESSAGE },
          ];
          completeDelivery(runCtx.runState, SAFE_DEGRADED_MESSAGE);
          await runCtx.runStore.putRunState(runCtx.runState);
          completed = true;
          ended = true;
          endReason = 'error_degraded';
          loopResult = { kind: 'ended', reason: 'error_degraded' };
        } else {
          throw error;
        }
      } finally {
        const activeAgentConfig = this.agentsById.get(runCtx.runState.activeAgentId);
        const extractionConfig = resolveExtractionConfig(activeAgentConfig?.memory);
        const extractors = activeAgentConfig?.memory?.extract;
        const extractionModel =
          activeAgentConfig?.controlModel ?? activeAgentConfig?.model ?? runCtx.controlModel;

        await closeRun({
          session: opened.session,
          runState: runCtx.runState,
          runStore: opened.runStore,
          sessionStore: this.sessionStore,
          auditBaseline,
          hooks: this.hooks,
          ctx: runCtx,
          ended,
          completed,
          endReason,
          extraction:
            !abortController.signal.aborted &&
            !blocked &&
            extractionConfig &&
            extractors?.length &&
            extractionModel
              ? {
                  config: extractionConfig,
                  turnMessageBaseline,
                  runStore: unleasedStore,
                  trackBackground: (promise) => this.trackBackgroundExtraction(promise),
                  betweenTurns: withConversationLock,
                  run: async () => {
                    const result = await runExtractors({
                      extractors: extractors as unknown as readonly Extractor[],
                      store: this.extractedValueStore,
                      model: extractionModel,
                      messages: runCtx.runState.messages,
                      ctx: {
                        agentId: runCtx.runState.activeAgentId,
                        sessionId: runCtx.session.id,
                        userId: runCtx.session.userId,
                        emit: runCtx.emit,
                        telemetry: runCtx.telemetry,
                      },
                      abortSignal: abortController.signal,
                    });
                    return extractionSucceeded(result);
                  },
                }
              : undefined,
        });
        await runHookSafely('onEnd', () => this.hooks?.onEnd?.(runCtx));
        emit({
          channel: 'client',
          type: 'done',
          payload: {
            sessionId: opened.session.id,
            usage: computeTurnTraceUsage(usageBaseline, runCtx.runState.state),
          },
        });
      }

      return {
        text: replyText(),
        toolResults: [],
        runId: opened.runState.runId,
      };
    };

    const runTurn = async (): Promise<TurnResult> => {
      abortController.signal.throwIfAborted();
      return withConversationLock(async () => {
        abortController.signal.throwIfAborted();
        const opened = await openRun(this.agentsById, {
          sessionId,
          userId: opts.userId,
          input: opts.input,
          selection: opts.selection,
          wake: opts.wake,
          agentId: opts.agentId,
          seedMessages: opts.seedMessages,
          historyDelta: opts.historyDelta,
          callerInstructions: opts.callerInstructions,
          signalDelivery: opts.signalDelivery,
          idempotencyKey: opts.idempotencyKey,
          turnId: opts.turnId,
          transcriptionModel: this.config.transcriptionModel,
          telemetry: this.telemetry,
          defaultAgentId: this.config.defaultAgentId,
          sessionStore: this.sessionStore,
          runStore: this.runStoreOverride,
          runId: addressedRunId,
          leaseHolder: this.leaseHolder,
          leaseTtlMs: this.leaseTtlMs,
          abortSignal: abortController.signal,
        });
        settleRunId(opened.runState.runId);
        if (opened.duplicate) {
          const { runId, lastDelivery } = opened.runState;
          const text = lastDelivery?.key === opts.idempotencyKey ? (lastDelivery?.text ?? '') : '';
          const done: StreamPart = { channel: 'client', type: 'done', payload: { sessionId } };
          await this.config.eventLog?.append(sessionId, [done], runId);
          bus.emit(done);
          return { text, toolResults: [], runId };
        }
        const unleasedStore = opened.runStore;
        const leasedStore = wrapWithRunLease(unleasedStore, {
          holder: this.leaseHolder,
          ttlMs: this.leaseTtlMs,
          state: opened.runState,
          onLost: (error) => abortController.abort(error),
        });
        opened.runStore = leasedStore;
        try {
          return await execute(opened, unleasedStore);
        } finally {
          await leasedStore.stopRenewing();
        }
      });
    };

    return createTurnHandle({
      bus,
      abortController,
      run: async () => {
        try {
          return await runTurn();
        } catch (error) {
          failRunId(error);
          throw error;
        } finally {
          opts.abortSignal?.removeEventListener('abort', cancel);
          unregister();
        }
      },
      runId: runIdPromise,
    });
  }

  /**
   * Bind an agent's tool surface, procedures, skills, memory, policies, and model
   * onto `runCtx`. Shared by both initial turn open and mid-turn agent handoffs.
   */
  private async bindAgentSurface(args: {
    agent: AgentConfig;
    runCtx: RunContext;
    knowledgeProvider?: KnowledgeProvider;
    recorder?: TraceRecorder;
    emit: (part: StreamPart) => void;
    isHandoff: boolean;
  }): Promise<AgentConfig> {
    const { agent, runCtx, knowledgeProvider, recorder, emit, isHandoff } = args;
    const model = agent.model ?? this.defaultModel;
    if (!model) {
      throw new Error('Runtime requires agent.model or config.defaultModel');
    }

    const surface = await buildAgentToolSurface(agent, runCtx.session, {
      configTools: this.config.tools,
      knowledgeProvider,
      defaultWorkingMemoryStore: this.config.defaultWorkingMemoryStore,
      extractedValueStore: this.extractedValueStore,
      resolvedSkillCache: readResolvedSkillsCache(runCtx.runState.state, agent.id),
    });
    if (surface.skillContentHash) {
      recorder?.recordSkillSnapshot(agent.id, surface.skillContentHash);
    }
    if (surface.resolvedSkillSnapshot) {
      const changed = mergeResolvedSkills(
        runCtx.runState.state,
        agent.id,
        surface.resolvedSkillSnapshot,
      );
      if (changed) {
        runCtx.runState.updatedAt = Date.now();
        await runCtx.runStore.putRunState(runCtx.runState);
      }
    }
    if (!isHandoff) {
      restoreLiveSkillCatalog(surface.skillCatalog, runCtx.runState.state);
    }

    const policies = resolveAgentPolicies(agent);
    const procedures = agent.procedures ?? [];
    const procedureTools = procedures.length
      ? buildProcedureTools(procedures, () => runCtx.runState.state)
      : {};

    const instructions =
      isHandoff && (this.config.silentHandoff ?? true)
        ? applyHandoffContinuation(agent.instructions)
        : agent.instructions;
    const effectiveAgent =
      agent.instructions && instructions !== agent.instructions
        ? { ...agent, instructions }
        : agent;

    runCtx.model = model;
    runCtx.controlModel = agent.controlModel ?? model;
    runCtx.baseInstructions = instructions;
    runCtx.limits = policies.limits;
    runCtx.validationPolicies = policies.validationPolicies;
    runCtx.outputProcessors = policies.outputProcessors;
    runCtx.policy = composePolicies(
      skillRestrictionPolicy(() => runCtx.skillActivations ?? []),
      agent.policy ?? this.config.policy ?? needsApprovalPolicy,
    );
    runCtx.autoRetrieve = knowledgeProvider
      ? buildAutoRetrieveProvider(knowledgeProvider, agent)
      : undefined;
    runCtx.memoryService = buildMemoryService(agent, this.extractedValueStore);
    runCtx.globalTools = surface.globalTools;
    runCtx.agentTools = agent.tools ?? {};
    runCtx.procedures = procedures;
    runCtx.procedureTools = procedureTools;
    runCtx.procedureCatalog = renderProcedureCatalog(procedures) || undefined;
    runCtx.skillPrompt = surface.skillPrompt;
    runCtx.workingMemoryPrompt = surface.workingMemoryPrompt;
    runCtx.workingMemoryTools = surface.workingMemoryTools;
    runCtx.fs = surface.resolvedWorkspace?.fs;
    runCtx.getSkill = surface.getSkill ?? createNoSkillsGetSkill();
    runCtx.skillMetaByName = surface.skillMetaByName;
    runCtx.skillCatalog = surface.skillCatalog;
    runCtx.toolExecutor = new CoreToolExecutor({
      tools: { ...surface.executorTools, ...procedureTools },
      enforcer: policies.enforcer,
      agentId: agent.id,
      onInterim: (message, toolName) => emitTextMessage(emit, message, { interim: { toolName } }),
      onChunk: (chunk, toolName, toolCallId) => {
        emit({
          channel: 'internal',
          type: 'tool-result',
          payload: { toolName, result: chunk, toolCallId, preliminary: true },
        });
      },
    });

    return effectiveAgent;
  }

  async runOnce(opts: RunOptions): Promise<AgentTrace> {
    return recordRunOnce(this, opts);
  }

  stream(opts: RunOptions): TurnHandle {
    return this.run(opts);
  }

  async getSession(sessionId: string): Promise<Session | null> {
    return this.sessionStore.get(sessionId);
  }

  async getTrace(traceId: string): Promise<AgentTrace | null> {
    await this.settleTraceWrites();
    return this.traceStore?.getTrace(traceId) ?? null;
  }

  async listTraces(sessionId: string): Promise<AgentTrace[]> {
    await this.settleTraceWrites();
    return this.traceStore?.listTraces(sessionId) ?? [];
  }

  getTraceStore(): TraceStore | undefined {
    return this.traceStore;
  }

  getDefaultAgentId(): string {
    return this.config.defaultAgentId;
  }

  getSessionStore(): SessionStore {
    return this.sessionStore;
  }

  getEventLog(): SessionEventLog | undefined {
    return this.config.eventLog;
  }

  getRunStore(sessionId = ''): RunStore {
    return resolveRunStore(this.sessionStore, sessionId, this.runStoreOverride);
  }

  async settled(): Promise<void> {
    await Promise.allSettled([...this.pendingExtractions]);
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.sessionStore.delete(sessionId);
    await this.config.eventLog?.delete(sessionId);
  }

  abortSession(sessionId: string, reason?: string): void {
    this.coordinator.abortSession(sessionId, reason);
  }

  async replayAuditLog(
    sessionId: string,
    opts?: AuditListOptions,
  ): Promise<ConversationAuditEntry[]> {
    const session = await this.sessionStore.get(sessionId);
    const inline = session?.metadata?.audit ?? [];
    if (typeof this.sessionStore.listAuditEntries !== 'function') {
      return filterAuditEntries(inline, opts);
    }

    const durable = await this.sessionStore.listAuditEntries(sessionId, opts);
    const byValue = new Map<string, ConversationAuditEntry>();
    for (const entry of [...durable, ...filterAuditEntries(inline, opts)]) {
      byValue.set(JSON.stringify(entry), entry);
    }
    return [...byValue.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  }

  async getRun(runId: string, sessionId?: string): Promise<RunHandle | null> {
    const scopeId = sessionId ?? runId;
    const session = await this.sessionStore.get(scopeId);
    if (!session) return null;
    const runState = await this.runStoreFor(session.id).getRunState(runId);
    if (!runState || runState.sessionId !== session.id) return null;
    return {
      runId: runState.runId,
      sessionId: runState.sessionId,
      status: runState.status,
      activeAgentId: runState.activeAgentId,
      waitingFor: runState.waitingFor,
      createdAt: runState.createdAt,
      updatedAt: runState.updatedAt,
    };
  }

  async getConversationLength(sessionId: string): Promise<number> {
    const runState = await this.runStoreFor(sessionId).getRunState(sessionId);
    return runState?.messages.length ?? 0;
  }

  /**
   * Replaces what a turn said with what the user really received, for example when a caller spoke
   * over the reply or a person closed the chat halfway. The next prompt then holds only words the
   * user knows, and an action with `requiresConfirmation` does not take a read-back that was cut
   * short as shown. Finished tool calls stay. Repeating it replaces the earlier correction.
   *
   * `turnId` is the one that `run` got. Only the newest turn of a conversation can be corrected. For
   * any other turn, or one that never opened, nothing changes and the result is `false`.
   */
  async correctTurn(
    sessionId: string,
    turnId: string,
    correction: TurnCorrection,
  ): Promise<boolean> {
    return this.changeBetweenTurns(sessionId, (run) => {
      const turn = run.lastTurn;
      return turn?.id === turnId && (() => applyTurnCorrection(run, turn, correction));
    });
  }

  /**
   * Adds messages that were exchanged outside a turn, without running the model. The conversation
   * must exist; to start one with a history, pass `seedMessages` to `run`. The messages become the
   * newest turn: with a `turnId`, `correctTurn` can still change what the assistant said in them.
   */
  async appendHistory(
    sessionId: string,
    messages: readonly ModelMessage[],
    turnId?: string,
  ): Promise<void> {
    rejectSystemRoleInCallerMessages(messages, 'appendHistory');
    await this.changeBetweenTurns(sessionId, (run) => () => {
      const lastUser = messages.map(({ role }) => role).lastIndexOf('user');
      run.lastTurn = {
        id: turnId,
        start: run.messages.length + Math.max(lastUser, 0),
        hasInput: lastUser >= 0,
      };
      run.messages = [...run.messages, ...messages];
      // These messages are not the reply that a retry looks for.
      if (run.pendingDelivery) run.pendingDelivery.messageCount = run.messages.length;
    });
  }

  /**
   * Changes the saved conversation while no turn of this process runs. `plan` reads the run and
   * returns the change, or `false` for none. Like a new message, it takes the run from a process
   * that still holds it.
   */
  private async changeBetweenTurns(
    sessionId: string,
    plan: (run: RunState) => false | (() => void),
  ): Promise<boolean> {
    return this.withConversationLock(sessionId, sessionId, async () => {
      const runStore = this.runStoreFor(sessionId);
      for (;;) {
        const run = await runStore.getRunState(sessionId);
        if (!run) throw new RunNotFoundError(sessionId);
        const change = plan(run);
        if (!change) return false;
        const steps = await runStore.getSteps(sessionId);
        const pending = unfinishedTool(steps);
        if (pending) throw new UncertainEffectError(pending.name, pending.key);
        if (run.leaseHolder && run.leaseHolder !== this.leaseHolder) {
          await transferRunLease(runStore, sessionId, run.leaseHolder, this.leaseHolder);
          continue;
        }
        const { limits } = this.agentsById.get(run.activeAgentId) ?? {};
        saveUnsettledWork(run, steps, limits?.maxToolResultTokens);
        change();
        run.updatedAt = Date.now();
        try {
          await runStore.putRunState(run, run.leaseHolder ? { leaseHolder: this.leaseHolder } : undefined);
        } catch (error) {
          if (error instanceof StaleWriteError) continue;
          throw error;
        }
        await mutateSessionWithRetry(this.sessionStore, sessionId, (latest) => {
          latest.messages = [...run.messages];
        });
        return true;
      }
    });
  }

  /** Holds the conversation, so nothing else in this process changes it meanwhile. */
  private async withConversationLock<T>(
    sessionId: string,
    runId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const releaseSession = await this.coordinator.sessions.acquire(sessionId);
    const releaseRun = await this.coordinator.runs.acquire(runId);
    try {
      return await work();
    } finally {
      releaseRun();
      releaseSession();
    }
  }

  async resumeFromEscalation(
    sessionId: string,
    opts?: { resolutionSummary?: string },
  ): Promise<void> {
    const session = await this.sessionStore.get(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    const runStore = this.runStoreFor(sessionId);
    const runState = await runStore.getRunState(sessionId);
    if (!runState) throw new Error(`No run state for session: ${sessionId}`);

    addSystemNote(
      runState,
      `[A human agent handled this conversation${
        opts?.resolutionSummary ? `. Resolution: ${opts.resolutionSummary}` : ''
      }. The assistant is now resuming.]`,
      { lifetime: 'run', tag: 'escalation-resume' },
    );
    runState.status = 'idle';
    runState.waitingFor = undefined;
    runState.updatedAt = Date.now();
    await runStore.putRunState(runState);

    await mutateSessionWithRetry(this.sessionStore, sessionId, (latest) => {
      latest.messages = [...runState.messages];
    });
  }

  private shouldTrace(sessionId: string, input?: unknown): boolean {
    if (this.traceSinks.length === 0) return false;
    const sampling = this.config.tracing?.sampling;
    if (typeof sampling === 'function') {
      try {
        return sampling({ sessionId, input });
      } catch {
        return false;
      }
    }
    if (sampling === undefined) return true;
    return sampling > 0 && (sampling >= 1 || Math.random() < sampling);
  }

  private writeSpan(original: AgentSpan): void {
    let span: AgentSpan | null = original;
    try {
      if (this.config.tracing?.redact) {
        span = this.config.tracing.redact(structuredClone(original));
      }
    } catch {
      return;
    }
    if (!span) return;
    for (const sink of this.traceSinks) {
      try {
        const result = sink.write(span);
        if (result instanceof Promise) {
          const pending = result
            .catch(() => {})
            .finally(() => this.pendingTraceWrites.delete(pending));
          this.pendingTraceWrites.add(pending);
        }
      } catch {
        // Derived observability never affects run correctness.
      }
    }
  }

  private async settleTraceWrites(): Promise<void> {
    await Promise.allSettled([...this.pendingTraceWrites]);
    await Promise.allSettled(this.traceSinks.map((sink) => sink.flush?.()));
  }

  private trackBackgroundExtraction(promise: Promise<void>): void {
    const pending = promise
      .catch(() => {})
      .finally(() => this.pendingExtractions.delete(pending));
    this.pendingExtractions.add(pending);
  }

  private flushTraceSinks(): void {
    for (const sink of this.traceSinks) {
      try {
        const result = sink.flush?.();
        if (result) {
          const pending = result
            .catch(() => {})
            .finally(() => this.pendingTraceWrites.delete(pending));
          this.pendingTraceWrites.add(pending);
        }
      } catch {
        // Export flushes are observational only.
      }
    }
  }

  private async applyCompaction(
    runCtx: RunContext,
    agent: AgentConfig,
    emit: (part: StreamPart) => void,
    force: boolean,
  ): Promise<boolean> {
    const config = this.config.compaction;
    if (!config) return false;
    const model = config.model ?? agent.controlModel ?? agent.model ?? this.defaultModel;
    if (!model) return false;

    const result = await compactMessages({
      messages: runCtx.runState.messages,
      model,
      config,
      force,
      lastPromptTokens: readLastPromptTokens(runCtx.runState.state),
      priorSummary: readSystemNote(runCtx.runState, 'compaction-summary'),
      telemetry: runCtx.telemetry,
    });

    if (!result.compacted) {
      if (force) {
        emit({
          channel: 'internal',
          type: 'compaction-skipped',
          payload: { reason: result.reason },
        });
      }
      return false;
    }

    runCtx.runState.messages = result.messages;
    const { lastTurn } = runCtx.runState;
    if (lastTurn) {
      const start = lastTurn.start - result.summarizedCount;
      runCtx.runState.lastTurn = {
        id: lastTurn.id,
        start: Math.max(start, 0),
        hasInput: lastTurn.hasInput && start >= 0,
      };
    }
    addSystemNote(runCtx.runState, result.summary, {
      lifetime: 'run',
      tag: 'compaction-summary',
    });

    if (runCtx.skillCatalog) {
      const catalog = runCtx.skillCatalog;
      runCtx.skillPrompt = renderSkillCatalogPrompt(catalog.entries());
      catalog.rebaseline();
      withInternalState(runCtx.runState.state, (internal) => {
        internal.skillCatalog = catalog.serialize();
      });
      removeSystemNote(runCtx.runState, SKILL_CATALOG_NOTE_TAG);
    }

    runCtx.runState.updatedAt = Date.now();
    await runCtx.runStore.putRunState(runCtx.runState);
    await mutateSessionWithRetry(this.sessionStore, runCtx.session.id, (latest) => {
      latest.messages = [...result.messages];
    });
    runCtx.session.messages = [...result.messages];

    emit({
      channel: 'internal',
      type: 'context-compacted',
      payload: {
        beforeTokens: result.beforeTokens,
        afterTokens: result.afterTokens,
        summarizedCount: result.summarizedCount,
      },
    });
    return true;
  }

  private async recoverFromOverflow(
    runCtx: RunContext,
    agent: AgentConfig,
    emit: (part: StreamPart) => void,
  ): Promise<void> {
    const compacted = await this.applyCompaction(runCtx, agent, emit, true);
    emit({
      channel: 'internal',
      type: 'context-overflow-recovered',
      payload: { compacted },
    });
  }

  private async dispatchEscalation(
    runCtx: RunContext,
    agent: AgentConfig,
    info: { reason: string; category?: EscalationReason },
    emit: (part: StreamPart) => void,
  ): Promise<EscalationOutcome | undefined> {
    const config = this.config.escalation;
    if (!config) return undefined;

    const model = config.model ?? agent.controlModel ?? agent.model ?? this.defaultModel;
    const request = await buildEscalationRequest({
      session: runCtx.session,
      runState: runCtx.runState,
      reason: info.reason,
      category: info.category,
      config,
      model,
      telemetry: runCtx.telemetry,
    });

    let outcome: EscalationOutcome;
    try {
      outcome = await config.handler(request);
    } catch (error) {
      outcome = {
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
      };
    }

    await runCtx.runStore.putRunState(runCtx.runState);
    const latestSession = await mutateSessionWithRetry(
      this.sessionStore,
      runCtx.session.id,
      (latest) => {
        recordEscalationOutcome(latest, info.category ?? 'user-request', outcome);
      },
    );
    runCtx.session.metadata = latestSession.metadata;

    emit({
      channel: 'internal',
      type: 'escalation',
      payload: {
        reason: info.reason,
        category: info.category,
        outcome: outcome.status,
        summary: request.summary,
      },
    });
    return outcome;
  }
}

export function createRuntime(config: HarnessConfig): Runtime {
  return new Runtime(config);
}

/**
 * A continued delivery replays finished tool calls. One that started and never finished has an
 * unknown outcome, so it blocks the turn unless its tool declares that repeating it is safe.
 */
function assertNoUncertainTool(steps: readonly StepRecord[], ctx: RunContext): void {
  const uncertain = steps.find(
    (step) =>
      step.kind === 'tool' &&
      step.status === 'running' &&
      step.name !== '__reserve' &&
      ctx.toolExecutor.getTool?.(step.name)?.retryPending !== true,
  );
  if (uncertain) throw new UncertainEffectError(uncertain.name, uncertain.key);

  // A version that did not record the model's decisions opened this turn. The model must be asked
  // again, and nothing can match its new calls to the ones that already ran.
  const { modelDecisions, runEpoch } = ctx.runState;
  const unmatched = steps.find(
    (step) =>
      !modelDecisions &&
      step.kind === 'tool' &&
      step.name !== '__reserve' &&
      step.epoch === (runEpoch ?? 0) &&
      ctx.toolExecutor.getTool?.(step.name)?.retryPending !== true,
  );
  if (unmatched) throw new UncertainEffectError(unmatched.name, unmatched.key);
}

/**
 * Runs the agent's output guards on the handoff message it wrote. Returns `undefined` when they
 * block it or fail, so the caller uses text the host wrote: a block message is about a normal
 * reply and may quote the rejected text in its rationale, and it would not mention the handoff.
 */
async function guardHandoffMessage(
  ctx: RunContext,
  message: string | undefined,
  toolCallsMade: ToolCallRecord[] = [],
): Promise<string | undefined> {
  const text = message?.trim();
  if (!text) return undefined;
  // The transfer call carries the message itself, so in full it would be evidence for its own claims.
  const evidence = toolCallsMade.map((call) => {
    if (!isHandoffResult(call.result)) return call;
    const { targetAgentId } = call.result;
    return { ...call, args: { targetAgentId }, result: { __handoff: true, targetAgentId } };
  });
  try {
    const guarded = await applyPostTurnPolicies(ctx, text, evidence);
    return guarded.proceed ? guarded.text.trim() : undefined;
  } catch (error) {
    if (ctx.abortSignal?.aborted) throw error;
    console.warn('[Kuralle] output guard failed on a handoff message; not sending it:', error);
    return undefined;
  }
}

/** The user must hear something during a handoff, so a failing or empty message uses `fallback`. */
async function resolveEscalationMessage(
  message: EscalationMessage | undefined,
  fallback: string,
  ctx: EscalationMessageContext,
): Promise<string> {
  try {
    const text = typeof message === 'function' ? await message(ctx) : message;
    return text?.trim() || fallback;
  } catch (error) {
    console.warn('[Kuralle] escalation message failed; sending the default:', error);
    return fallback;
  }
}

function persistsExtractedValues(agents: Iterable<AgentConfig>): boolean {
  for (const agent of agents) {
    if (agent.memory?.extract?.some((extractor) => extractor.persist)) return true;
  }
  return false;
}

function indexAgents(agents: AgentConfig[]): Map<string, AgentConfig> {
  const map = new Map<string, AgentConfig>();
  for (const agent of agents) {
    map.set(agent.id, agent);
    for (const child of agent.agents ?? []) {
      map.set(child.id, child);
    }
  }
  return map;
}

function collectAssistantText(messages: ModelMessage[]): string {
  const last = messages[messages.length - 1];
  if (last?.role === 'assistant' && typeof last.content === 'string') {
    return last.content;
  }
  return '';
}
