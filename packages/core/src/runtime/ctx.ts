import { UncertainEffectError } from '../tools/effect/errors.js';
import type { LanguageModel, ModelMessage, TelemetryOptions } from 'ai';
import type { Session } from '../types/session.js';
import type {
  EffectToolExecutor,
  MemoryService,
  AutoRetrieveProvider,
  RunContext, ToolContext,
} from '../types/run-context.js';
import type { StreamPart } from '../types/stream.js';
import type { ValidationCapability } from '../capabilities/ValidationCapability.js';
import type { OutputProcessor } from '../types/processors.js';
import type { Limits } from '../types/guardrails.js';
import type { FileSystem } from '../types/filesystem.js';
import type {
  FrozenToolOperation,
  InterruptRequest,
  ModelDecision,
  RunState,
  SignalDelivery,
  StepKind,
  StepRecord,
} from './durable/types.js';
import type { RunStore } from './durable/RunStore.js';
import { RunLeaseLostError, SuspendError } from './durable/RunStore.js';
import {
  clockEffectKey,
  approvalEffectKey,
  decisionKey,
  logicalRunId,
  nonReplayPrefix,
  pauseEffectKey,
  stableEffectKey,
  toolEffectKey,
  valueHash,
} from './durable/idempotency.js';
import { findStepByKey, recordSignalDelivery } from './durable/replay.js';
import { attachContinuation, findDecision, settleDecisions } from './durable/decisions.js';
import { RecoverableToolError, ToolApprovalDeniedError } from '../tools/effect/errors.js';
import type { SerialScope } from '../tools/effect/SerialGate.js';
import { checkConfirmation, latestExchange, type ConfirmationCheck } from '../harness/confirmation.js';
import { isControlFlowSignal, stopsTurn } from './controlFlowSignal.js';
import { needsApprovalPolicy, type Policy } from './policies/toolPolicy.js';
import type { StandardSchemaV1 } from '../types/standard-schema.js';
import type { WakeOptions } from '../scheduler/index.js';
import type { HitlInterrupt } from '../types/stream.js';
import { appendConversationAudit } from '../audit/record.js';
import { toolDeniedResult, toolErrorResult } from '../tools/controlResults.js';
import { z } from 'zod';
import { toolResultMessage } from './channels/executeModelTool.js';
import { createNoSkillsGetSkill } from '../skills/skillHandle.js';
import type { SkillHandle } from '../skills/skillHandle.js';
import type { SkillLike, SkillMeta } from '../types/skills.js';
import {
  isSuccessfulLoadSkillResult,
  recordSkillActivation,
  type SkillActivation,
} from '../skills/skillActivation.js';
import type { LiveSkillCatalog } from '../skills/liveSkillCatalog.js';
import {
  diffSkillCatalog,
  renderSkillCatalogDelta,
  SKILL_CATALOG_NOTE_TAG,
} from '../skills/skillCatalog.js';
import { addSystemNote } from './systemNotes.js';
import { withInternalState } from './internalRunState.js';

const APPROVAL_SIGNAL = '__approval';
const APPROVAL_DELIVERY_SCHEMA = z.object({}).strict();
const APPROVAL_RESPONSE_SCHEMA = {
  type: 'object',
  required: ['requestId', 'decision'],
  additionalProperties: false,
  properties: {
    requestId: { type: 'string' },
    decision: { enum: ['approve', 'deny'] },
    reason: { type: 'string' },
  },
};

interface EffectClock {
  now(): number;
  uuid(): string;
}

export interface CtxDeps {
  session: Session;
  runState: RunState;
  runStore: RunStore;
  steps: StepRecord[];
  toolExecutor: EffectToolExecutor;
  model: LanguageModel;
  controlModel?: LanguageModel;
  validationPolicies?: ValidationCapability[];
  outputProcessors?: OutputProcessor[];
  limits?: Limits;
  autoRetrieve?: AutoRetrieveProvider;
  memoryService?: MemoryService;
  fs?: FileSystem;
  bargeIn?: AbortSignal;
  abortSignal?: AbortSignal;
  clock?: EffectClock;
  emit?: (part: StreamPart) => void;
  /** Decides allow / ask / deny per tool call. Defaults to honouring `needsApproval`. */
  policy?: Policy;
  signalDelivery?: SignalDelivery;
  getSkill?: (name: string) => SkillHandle;
  skillMetaByName?: ReadonlyMap<string, SkillMeta>;
  skillActivations?: SkillActivation[];
  skillCatalog?: LiveSkillCatalog;
  telemetry?: TelemetryOptions;
  wake?: WakeOptions;
  confirmationCheck?: ConfirmationCheck;
}

function publicInterrupt(request: InterruptRequest): HitlInterrupt {
  return {
    requestId: request.requestId,
    kind: request.kind,
    signalName: request.signalName,
    ...(request.operation
      ? {
          operation: {
            toolCallId: request.operation.toolCallId,
            toolName: request.operation.toolName,
            args: request.operation.args,
            argsHash: request.operation.argsHash,
          },
        }
      : {}),
    display: request.display,
    responseSchema: request.responseSchema,
    deadline: request.deadline,
    allowedDecisions: request.allowedDecisions,
    createdAt: request.createdAt,
  };
}

function auditContext(deps: CtxDeps) {
  return {
    sessionId: deps.session.id,
    conversationId: deps.session.conversationId,
    userId: deps.session.userId,
    agentId: deps.runState.activeAgentId,
  };
}

export function contextFromSnapshot(deps: CtxDeps): RunContext {
  let effectOrdinal = 0;
  const steps = deps.steps;
  const clock: EffectClock = deps.clock ?? {
    now: () => Date.now(),
    uuid: () => globalThis.crypto.randomUUID(),
  };

  const emit = deps.emit ?? (() => {});

  // Losing the run stops the turn, not the tool in flight: a cancelled call would be recorded as if
  // it had no effect, and only its real outcome tells the new holder what happened.
  const toolAbort = new AbortController();
  const cancelTools = () => {
    const reason: unknown = deps.abortSignal?.reason;
    if (!(reason instanceof RunLeaseLostError)) toolAbort.abort(reason);
  };
  if (deps.abortSignal?.aborted) cancelTools();
  else deps.abortSignal?.addEventListener('abort', cancelTools, { once: true });
  const toolSignal = deps.bargeIn ?? (deps.abortSignal && toolAbort.signal);

  // Mutable holder: handoff reassigns runCtx.toolExecutor; ctx.tool must see the swap.
  const toolExecutorHolder = { executor: deps.toolExecutor };
  // Swappable for the same reason the executor is: a handoff changes which agent is
  // acting, and the new agent's policy must govern its calls. Leaving the source agent's
  // policy in place would let a delegated read-only worker inherit write permission.
  const policyHolder = { policy: deps.policy ?? needsApprovalPolicy };
  const getSkill = deps.getSkill ?? createNoSkillsGetSkill();
  const skillActivations = deps.skillActivations;

  // Swappable for the same reason `getSkill`/`policy`/`toolExecutor` are: a handoff changes
  // which agent is acting, and `load_skill` issued after a handoff must record the TARGET's
  // activation — which needs the target's skill metadata. Leaving the source agent's map in
  // place silently dropped the activation: load_skill returned instructions, but no
  // restriction was ever recorded, so the target's `allowed-tools` boundary evaporated.
  const skillMetaHolder = { map: deps.skillMetaByName };

  // Swappable for the same reason as the skill metadata: a handoff changes which agent is
  // acting, and add/remove must mutate the TARGET's live catalog. Held (not captured by value)
  // so the add/remove methods below keep reading the current agent's catalog after a swap.
  const liveCatalogHolder = { current: deps.skillCatalog };

  const maybeActivateLoadedSkill = (toolName: string, args: unknown, result: unknown): void => {
    if (
      toolName !== 'load_skill' ||
      !skillActivations ||
      (!skillMetaHolder.map && !liveCatalogHolder.current) ||
      !isSuccessfulLoadSkillResult(result)
    ) {
      return;
    }
    const skillName = (args as { name?: string }).name;
    if (!skillName) return;
    // A skill added mid-session is not in the frozen baseline map — resolve its metadata
    // (including `allowedTools`) from the live catalog so the a3 tool boundary still applies.
    const meta = skillMetaHolder.map?.get(skillName) ?? liveCatalogHolder.current?.meta(skillName);
    if (!meta) return;
    recordSkillActivation(skillActivations, meta);
  };

  // Announce a live-catalog change exactly once: diff against the last-announced snapshot,
  // and if nothing moved, do nothing (handles a repeated add/remove). Otherwise deliver the
  // delta as a runtime system note (never by rewriting `skillPrompt`), advance the snapshot,
  // and persist the catalog state with the note in one write — so a committed change cannot
  // be narrated twice on resume, and a crash before the write re-diffs and emits once.
  const announceCatalogChange = async (): Promise<void> => {
    const catalog = liveCatalogHolder.current;
    if (!catalog) return;
    const delta = diffSkillCatalog(catalog.announcedSnapshot(), catalog.entries());
    if (delta.added.length === 0 && delta.removed.length === 0) return;
    const roster = catalog.entries().map((entry) => entry.name);
    const text = renderSkillCatalogDelta(delta, roster);
    addSystemNote(deps.runState, text, { lifetime: 'run', tag: SKILL_CATALOG_NOTE_TAG });
    catalog.setAnnouncedSnapshot(catalog.entries());
    withInternalState(deps.runState.state, (internal) => {
      internal.skillCatalog = catalog.serialize();
    });
    deps.runState.updatedAt = Date.now();
    await deps.runStore.putRunState(deps.runState);
  };

  let pendingAppendTail = Promise.resolve();
  const serializePendingAppend = <T>(operation: () => Promise<T>): Promise<T> => {
    const previous = pendingAppendTail;
    let release!: () => void;
    pendingAppendTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    return previous.then(async () => {
      try {
        return await operation();
      } finally {
        release();
      }
    });
  };

  const consumeCallsite = (): string => {
    const site = String(effectOrdinal);
    effectOrdinal += 1;
    return site;
  };

  const isFinishedStep = (hit: StepRecord): boolean => {
    if (hit.status === 'finished') {
      return true;
    }
    if (hit.status === 'running') {
      return false;
    }
    if (hit.status === 'error' || hit.error) {
      return false;
    }
    return hit.result !== undefined;
  };

  const updateLocalStep = (key: string, patch: Partial<StepRecord>): void => {
    const idx = steps.findIndex((step) => step.key === key);
    if (idx >= 0) {
      steps[idx] = { ...steps[idx]!, ...patch };
    }
  };

  const appendAt = async (index: number, step: Omit<StepRecord, 'index'>): Promise<void> => {
    const record: StepRecord = { ...step, index, epoch: deps.runState.runEpoch ?? 0 };
    await deps.runStore.appendStep(deps.runState.runId, record);
    const localIdx = steps.findIndex((step) => step.index === index);
    if (localIdx >= 0) {
      steps[localIdx] = record;
    } else {
      while (steps.length < index) {
        steps.push({
          index: steps.length,
          key: `__reserve:${deps.runState.runId}:${steps.length}`,
          kind: 'tool',
          name: '__reserve',
          status: 'running',
          startedAt: record.startedAt,
          epoch: record.epoch,
        });
      }
      if (steps.length === index) {
        steps.push(record);
      } else {
        steps[index] = record;
      }
    }
  };

  /** Appends at the reserved `index`, or takes the next free one. */
  const appendStep = async (step: Omit<StepRecord, 'index'>, index?: number): Promise<void> => {
    if (index !== undefined) return appendAt(index, step);
    if (deps.runStore.reserveSteps) {
      return appendAt((await deps.runStore.reserveSteps(deps.runState.runId, 1))[0]!, step);
    }
    // Stores without an atomic reservation take the next index, one append at a time.
    return serializePendingAppend(() => appendAt(steps.length, step));
  };

  const replayOrExecute = async (
    key: string,
    kind: StepKind,
    name: string,
    execute: () => Promise<unknown>,
    options?: { index?: number; retryPending?: boolean },
  ): Promise<unknown> => {
    const hit = findStepByKey(steps, key);
    if (hit) {
      if (hit.status === 'error' || hit.error) {
        const { name: errorName, message } = hit.error!;
        // The model may correct this one, so it must not come back as a malfunction.
        if (errorName === 'RecoverableToolError') throw new RecoverableToolError(message);
        throw Object.assign(new Error(message), { name: errorName });
      }
      if (isFinishedStep(hit)) {
        return hit.result;
      }
    }

    const isRetry = hit?.status === 'running';
    if (isRetry && kind === 'tool' && options?.retryPending !== true) {
      throw new UncertainEffectError(name, key);
    }

    if (hit?.status === 'paused') {
      // The tool stopped at a decision it asked for inside `execute`. It runs again from the start,
      // and the calls it had finished answer from the journal.
      await deps.runStore.finalizeStep(deps.runState.runId, key, { status: 'running' });
      updateLocalStep(key, { status: 'running' });
    } else if (!isRetry) {
      await appendStep(
        { key, kind, name, status: 'running', startedAt: Date.now() },
        hit?.index ?? options?.index,
      );
    }

    let result: unknown;
    let failure: Error | undefined;
    try {
      result = await execute();
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error));
    }
    if (isControlFlowSignal(failure)) {
      // A call inside the tool waits for a decision. The tool runs again after it.
      await deps.runStore.finalizeStep(deps.runState.runId, key, { status: 'paused' });
      updateLocalStep(key, { status: 'paused' });
      throw failure;
    }
    // Another process has the run, or a call inside has an unknown outcome. What the tool itself did
    // before that is unknown too, so its step stays `running` and must not run again by itself.
    if (stopsTurn(failure)) throw failure;
    const finishedAt = Date.now();
    const patch = failure
      ? { status: 'error' as const, error: { name: failure.name, message: failure.message }, finishedAt }
      : { status: 'finished' as const, result, finishedAt };
    try {
      await deps.runStore.finalizeStep(deps.runState.runId, key, patch);
      updateLocalStep(key, patch);
      if (!failure) {
        deps.runState.updatedAt = finishedAt;
        await deps.runStore.putRunState(deps.runState);
      }
    } catch (error) {
      // The outcome is recorded by now. Only the run belongs to someone else.
      if (error instanceof RunLeaseLostError) throw error;
      if (kind === 'tool') throw new UncertainEffectError(name, key, error);
      throw error;
    }
    if (failure) throw failure;
    return result;
  };

  const effectRunId = () => logicalRunId(deps.runState.runId, deps.runState.runEpoch);

  const countDecision = (ordinal: number): void => {
    const { made = 0, settled = 0 } = deps.runState.modelDecisions ?? {};
    deps.runState.modelDecisions = { made: Math.max(made, ordinal + 1), settled };
  };

  let resumedToolOutcome: import('../types/run-context.js').ResumedToolOutcome | undefined;

  const recordDecisionAudit = (decision: NonNullable<StepRecord['interruptDecision']>) => {
    appendConversationAudit(deps.session, auditContext(deps), {
      type: 'interrupt-decided',
      requestId: decision.requestId,
      signalId: decision.signalId,
      actor: decision.actor,
      ...(decision.decision !== undefined ? { decision: decision.decision } : {}),
      ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
      decidedAt: new Date(decision.decidedAt).toISOString(),
    });
  };

  const suspendForSignal = async (
    request: InterruptRequest,
    recordRequested: boolean,
  ): Promise<never> => {
    if (recordRequested) {
      appendConversationAudit(deps.session, auditContext(deps), {
        type: 'interrupt-requested',
        requestId: request.requestId,
        signalName: request.signalName,
        kind: request.kind,
        ...(request.operation
          ? {
              operation: {
                toolCallId: request.operation.toolCallId,
                toolName: request.operation.toolName,
                args: request.operation.args,
                argsHash: request.operation.argsHash,
              },
            }
          : {}),
        display: request.display,
        deadline: request.deadline,
        allowedDecisions: request.allowedDecisions,
        requestedAt: new Date(request.createdAt).toISOString(),
      });
    }
    deps.runState.waitingFor = request;
    deps.runState.status = 'paused';
    deps.runState.updatedAt = Date.now();
    await deps.runStore.putRunState(deps.runState);
    emit({
      channel: 'internal',
      type: 'paused',
      payload: {
        waitingFor: request.signalName,
        interrupt: publicInterrupt(request),
      },
    });
    throw new SuspendError(request.signalName);
  };

  const pauseEffect = async (
    signalName: string,
    options: {
      kind: 'approval' | 'signal';
      title: string;
      description?: string;
      schema: StandardSchemaV1;
      responseSchema: Record<string, unknown>;
      deadline?: number;
      meta?: Record<string, unknown>;
      callsite?: string;
      resumeKey?: string;
      requestId?: string;
      operation?: FrozenToolOperation;
    },
  ): Promise<unknown> => {
    const callsite = options.callsite ?? consumeCallsite();
    const key = options.resumeKey ?? pauseEffectKey(effectRunId(), callsite, signalName);
    const hit = findStepByKey(steps, key);
    if (hit) {
      if (hit.status === 'error' || hit.error) {
        throw Object.assign(new Error(hit.error!.message), { name: hit.error!.name });
      }
      if (hit.status === 'finished' || hit.result !== undefined) {
        return hit.result;
      }
    }

    const existing =
      deps.runState.waitingFor?.resumeKey === key
        ? deps.runState.waitingFor
        : undefined;
    const createdAt = existing?.createdAt ?? Date.now();
    const request: InterruptRequest = existing ?? {
      requestId: options.requestId ?? `interrupt-${key.slice(0, 24)}`,
      kind: options.kind,
      signalName,
      callsite,
      resumeKey: key,
      createdAt,
      deadline: options.deadline ?? null,
      ...(options.meta !== undefined ? { meta: options.meta } : {}),
      display: {
        title: options.title,
        ...(options.description !== undefined ? { description: options.description } : {}),
      },
      allowedDecisions: options.kind === 'approval' ? ['approve', 'deny'] : [],
      responseSchema: options.responseSchema,
      ...(options.operation ? { operation: options.operation } : {}),
    };

    // A delivery answers one request. A turn that continues after it can ask for another decision.
    if (deps.signalDelivery?.requestId === request.requestId) {
      await recordSignalDelivery(
        deps.runStore,
        deps.runState,
        deps.signalDelivery,
        { schema: options.schema, onDecision: recordDecisionAudit },
      );
      const persisted = await deps.runStore.getSteps(deps.runState.runId);
      steps.splice(0, steps.length, ...persisted);
      const recorded = findStepByKey(steps, key);
      if (!recorded || recorded.result === undefined) {
        throw new Error(`Signal ${signalName} was recorded without a resumable result`);
      }
      return recorded.result;
    }

    await suspendForSignal(request, existing === undefined);
    throw new Error('unreachable');
  };

  const signal = async <T>(
    name: string,
    opts: {
      schema: StandardSchemaV1<unknown, T>;
      responseSchema?: Record<string, unknown>;
      title?: string;
      description?: string;
      deadline?: number;
      meta?: Record<string, unknown>;
    },
  ): Promise<T> => {
    return pauseEffect(name, {
      kind: 'signal',
      title: opts.title ?? `Waiting for ${name}`,
      description: opts.description,
      schema: opts.schema,
      responseSchema: opts.responseSchema ?? {
        type: 'object',
        description: `Payload for ${name}`,
      },
      deadline: opts.deadline,
      meta: opts.meta,
    }) as Promise<T>;
  };

  const readClock = async (
    kind: 'now' | 'uuid',
    callsite: string,
    read: () => number | string,
  ): Promise<unknown> =>
    replayOrExecute(clockEffectKey(effectRunId(), callsite, kind), kind, kind, async () => read());

  /**
   * What a tool calls from `execute` is numbered within that tool. A number shared by the whole
   * turn would shift when the tool, or one before it, answers from the journal without running.
   */
  const nestedEffects = (
    effectKey: string,
    callerScope: SerialScope,
  ): Pick<ToolContext, 'tool' | 'now' | 'uuid'> => {
    const scope = stableEffectKey(effectKey);
    let ordinal = 0;
    const nextCallsite = () => `${scope}/${ordinal++}`;
    return {
      tool: (name, args, options) =>
        context.tool(name, args, {
          ...options,
          callsite: options?.callsite ?? nextCallsite(),
          callerScope,
        }),
      now: () => readClock('now', nextCallsite(), clock.now) as Promise<number>,
      uuid: () => readClock('uuid', nextCallsite(), clock.uuid) as Promise<string>,
    };
  };

  const toolContext = (
    effectKey: string,
    serialScope: SerialScope,
    overrides?: ToolContext,
  ): ToolContext => ({
    session: deps.session,
    runState: deps.runState,
    ...nestedEffects(effectKey, serialScope),
    emit: context.emit,
    fs: context.fs,
    getSkill: context.getSkill,
    abortSignal: toolSignal,
    wake: deps.wake,
    ...overrides,
    effectKey,
  });

  const context: RunContext = {
    session: deps.session,
    runState: deps.runState,
    runStore: deps.runStore,
    emit,
    get toolExecutor() {
      return toolExecutorHolder.executor;
    },
    set toolExecutor(executor: EffectToolExecutor) {
      toolExecutorHolder.executor = executor;
    },
    get policy() {
      return policyHolder.policy;
    },
    set policy(policy: Policy) {
      policyHolder.policy = policy ?? needsApprovalPolicy;
    },
    model: deps.model,
    controlModel: deps.controlModel ?? deps.model,
    validationPolicies: deps.validationPolicies ?? [],
    outputProcessors: deps.outputProcessors ?? [],
    limits: deps.limits,
    autoRetrieve: deps.autoRetrieve,
    memoryService: deps.memoryService,
    fs: deps.fs,
    getSkill,
    skillActivations,
    get skillMetaByName(): ReadonlyMap<string, SkillMeta> | undefined {
      return skillMetaHolder.map;
    },
    set skillMetaByName(map: ReadonlyMap<string, SkillMeta> | undefined) {
      skillMetaHolder.map = map;
    },
    get skillCatalog(): LiveSkillCatalog | undefined {
      return liveCatalogHolder.current;
    },
    set skillCatalog(catalog: LiveSkillCatalog | undefined) {
      liveCatalogHolder.current = catalog;
    },
    addSkill: async (skill: SkillLike) => {
      const catalog = liveCatalogHolder.current;
      if (!catalog) return;
      catalog.add(skill);
      await announceCatalogChange();
    },
    removeSkill: async (name: string) => {
      const catalog = liveCatalogHolder.current;
      if (!catalog || !catalog.remove(name)) return;
      await announceCatalogChange();
    },
    bargeIn: deps.bargeIn,
    abortSignal: deps.abortSignal,
    telemetry: deps.telemetry,
    wake: deps.wake,
    reserveCallsites: (count: number) => {
      const sites: string[] = [];
      for (let i = 0; i < count; i++) {
        sites.push(consumeCallsite());
      }
      return sites;
    },
    tool: async (name, args, options) => {
      const def = options?.def ?? toolExecutorHolder.executor.getTool?.(name);
      const callsite = options?.callsite ?? consumeCallsite();
      const logicalId = effectRunId();
      const imperative = options?.toolCallId === undefined;
      const toolCallId = options?.toolCallId ?? globalThis.crypto.randomUUID();
      let effectKey = toolEffectKey(logicalId, callsite, name, args, def);
      if (def?.replay === false) {
        const prefix = nonReplayPrefix(effectKey);
        const pending = steps.find((s) => s.status === 'running' && s.key.startsWith(prefix));
        if (pending) throw new UncertainEffectError(name, pending.key);
        effectKey = `${prefix}${toolCallId}`;
        // A replayed decision repeats its call id, and this tool must run again.
        const ran = findStepByKey(steps, effectKey);
        if (ran && ran.status !== 'paused') {
          effectKey = `${prefix}${globalThis.crypto.randomUUID()}`;
        }
      }
      const verdict = await policyHolder.policy.decide({ toolName: name, args, def });
      if (verdict.kind === 'deny') {
        throw new ToolApprovalDeniedError(name, 'policy', verdict.reason);
      }
      // Before the approval, so that nobody is asked to approve a call that may not run. A call that
      // already started passed this check, and its answer must not change when it runs again.
      if (def?.guard && !findStepByKey(steps, effectKey)) {
        const refusal = await def.guard(args, {
          effectKey,
          state: deps.runState.state,
          userAgrees: async (action) => {
            const exchange = latestExchange(deps.runState.messages);
            if (!exchange) return false;
            return (deps.confirmationCheck ?? checkConfirmation)({
              ...exchange,
              ...action,
              model: context.controlModel,
              ctx: context,
            });
          },
        });
        if (refusal !== undefined) {
          return replayOrExecute(effectKey, 'tool', name, async () => refusal, { index: options?.index });
        }
        deps.runState.updatedAt = Date.now();
        await deps.runStore.putRunState(deps.runState);
      }
      if (verdict.kind === 'ask') {
        const approvalKey = approvalEffectKey(logicalId, effectKey, name, args);
        const operation: FrozenToolOperation = {
          toolCallId,
          toolName: name,
          args,
          argsHash: valueHash(args),
          effectKey,
          callsite,
          ...(options?.index !== undefined ? { stepIndex: options.index } : {}),
          source: imperative ? 'action' : 'model',
        };
        const decision = (await pauseEffect(APPROVAL_SIGNAL, {
          kind: 'approval',
          title: verdict.title ?? `Approve tool: ${name}`,
          schema: APPROVAL_DELIVERY_SCHEMA,
          responseSchema: APPROVAL_RESPONSE_SCHEMA,
          callsite,
          resumeKey: approvalKey,
          requestId: `approval-${approvalKey.slice(0, 24)}`,
          operation,
        })) as { approved: boolean; by?: string };
        if (!decision.approved) {
          throw new ToolApprovalDeniedError(name, decision.by);
        }
      }
      if (imperative) {
        emit({
          channel: 'internal',
          type: 'tool-call',
          payload: { toolName: name, args, toolCallId, imperative: true },
        });
      }
      const partOfRunningTool = options?.callerScope?.finishes === true;
      const serialScope: SerialScope = {
        gate: options?.callerScope?.gate,
        finishes: partOfRunningTool || !def?.interruptible,
      };
      const executeTool = () =>
        toolExecutorHolder.executor.execute({
          name,
          args,
          session: deps.session,
          toolCallId,
          abortSignal: partOfRunningTool ? undefined : toolSignal,
          def: options?.def,
          toolCtx: toolContext(effectKey, serialScope, options?.toolCtx),
          serialScope,
        });

      const finishImperative = async (result: unknown) => {
        if (imperative) {
          emit({
            channel: 'internal',
            type: 'tool-result',
            payload: { toolName: name, result, toolCallId, imperative: true },
          });
        }
        return result;
      };

      const result = await replayOrExecute(effectKey, 'tool', name, executeTool, { index: options?.index, retryPending: def?.retryPending });
      maybeActivateLoadedSkill(name, args, result);
      return finishImperative(result);
    },
    approve: async (req) => {
      return pauseEffect(APPROVAL_SIGNAL, {
        kind: 'approval',
        title: req.title,
        description: req.description,
        schema: APPROVAL_DELIVERY_SCHEMA,
        responseSchema: APPROVAL_RESPONSE_SCHEMA,
      }) as Promise<{
        approved: boolean;
        by?: string;
      }>;
    },
    signal,
    recordedDecision: (step) => {
      const ordinal = (deps.runState.modelDecisions?.settled ?? 0) + step;
      const decision = findDecision(deps.runState, steps, ordinal);
      if (decision) countDecision(ordinal);
      return decision;
    },
    recordDecision: async (step, { calls, messages, text }, localTools) => {
      const ordinal = (deps.runState.modelDecisions?.settled ?? 0) + step;
      const logicalId = effectRunId();
      const decision: ModelDecision = {
        messages,
        text,
        calls: calls.map(({ toolCallId, toolName, input }, index) => {
          const callsite = `model:${ordinal}:${index}`;
          const def = localTools?.[toolName] ?? toolExecutorHolder.executor.getTool?.(toolName);
          let effectKey: string | undefined;
          try {
            effectKey = toolEffectKey(logicalId, callsite, toolName, input, def);
          } catch {
            // The tool's `idempotencyKey` threw. The call fails the same way when it is made.
          }
          return { toolCallId, toolName, input, callsite, effectKey };
        }),
      };
      countDecision(ordinal);
      const now = Date.now();
      await appendStep({
        key: decisionKey(logicalId, ordinal),
        kind: 'model',
        name: 'model',
        status: 'finished',
        result: decision,
        startedAt: now,
        finishedAt: now,
      });
      return decision;
    },
    attachInterruptContinuation: async (messages) => {
      const waitingFor = deps.runState.waitingFor;
      if (!waitingFor?.operation || waitingFor.operation.source !== 'model') return;
      attachContinuation(deps.runState, steps, messages);
      deps.runState.updatedAt = Date.now();
      await deps.runStore.putRunState(deps.runState);
    },
    resumePendingInterrupt: async (def) => {
      const request = deps.runState.waitingFor;
      const delivery = deps.signalDelivery;
      if (!request || request.kind !== 'approval') return undefined;

      // A delivery is present on the resume call itself. On any later turn there is none,
      // but a decision may already be recorded — that is the crash window between the
      // decision landing and its operation executing, and it must still be recoverable.
      if (delivery) {
        await recordSignalDelivery(
          deps.runStore,
          deps.runState,
          delivery,
          { schema: APPROVAL_DELIVERY_SCHEMA, onDecision: recordDecisionAudit },
        );
      }
      const persisted = await deps.runStore.getSteps(deps.runState.runId);
      steps.splice(0, steps.length, ...persisted);
      const decisionStep = findStepByKey(steps, request.resumeKey);
      const decision = decisionStep?.result as
        | { approved: boolean; by?: string; reason?: string }
        | undefined;
      if (!decision) {
        // Still genuinely waiting on a human; not an error.
        if (!delivery) return undefined;
        throw new Error(`Approval ${request.requestId} has no recorded decision`);
      }
      const operation = request.operation;
      if (!operation) return undefined;

      const operationAudit = {
        toolCallId: operation.toolCallId,
        toolName: operation.toolName,
        args: operation.args,
        argsHash: operation.argsHash,
      };
      let result: unknown;
      let failed = false;

      if (!decision.approved) {
        result = toolDeniedResult(operation.toolName, decision.by, decision.reason);
        appendConversationAudit(deps.session, auditContext(deps), {
          type: 'interrupt-executed',
          requestId: request.requestId,
          operation: operationAudit,
          outcome: 'denied',
          resultPreview: JSON.stringify(result).slice(0, 500),
          executedAt: new Date().toISOString(),
        });
      } else {
        emit({
          channel: 'internal',
          type: 'tool-call',
          payload: {
            toolName: operation.toolName,
            args: operation.args,
            toolCallId: operation.toolCallId,
            ...(operation.source === 'action' ? { imperative: true } : {}),
          },
        });
        const serialScope: SerialScope = { finishes: !def?.interruptible };
        const execute = () =>
          toolExecutorHolder.executor.execute({
            name: operation.toolName,
            args: operation.args,
            session: deps.session,
            toolCallId: operation.toolCallId,
            abortSignal: toolSignal,
            def,
            toolCtx: toolContext(operation.effectKey, serialScope),
            serialScope,
          });
        try {
          result = await replayOrExecute(
            operation.effectKey,
            'tool',
            operation.toolName,
            execute,
            { index: operation.stepIndex, retryPending: def?.retryPending },
          );
          maybeActivateLoadedSkill(operation.toolName, operation.args, result);
          appendConversationAudit(deps.session, auditContext(deps), {
            type: 'interrupt-executed',
            requestId: request.requestId,
            operation: operationAudit,
            outcome: 'succeeded',
            resultPreview: JSON.stringify(result).slice(0, 500),
            executedAt: new Date().toISOString(),
          });
        } catch (error) {
          if (isControlFlowSignal(error)) {
            // The approved call needs another decision first. It continues after that one.
            deps.runState.waitingFor!.resumes = request;
            await deps.runStore.putRunState(deps.runState);
            throw error;
          }
          appendConversationAudit(deps.session, auditContext(deps), {
            type: 'interrupt-executed',
            requestId: request.requestId,
            operation: operationAudit,
            outcome: 'failed',
            errorMessage: error instanceof Error ? error.message : String(error),
            executedAt: new Date().toISOString(),
          });
          if (stopsTurn(error)) throw error;
          // A tool that made this call reads the saved error when it runs again.
          failed = true;
          result = toolErrorResult(error);
        }
        emit({
          channel: 'internal',
          type: 'tool-result',
          payload: {
            toolName: operation.toolName,
            result,
            toolCallId: operation.toolCallId,
            ...(operation.source === 'action' ? { imperative: true } : {}),
          },
        });
      }

      if (request.continuation?.length) {
        deps.runState.messages = [...deps.runState.messages, ...request.continuation];
      }
      if (operation.source === 'model' || request.transcriptCallId) {
        settleDecisions(deps.runState);
        deps.runState.messages = [
          ...deps.runState.messages,
          toolResultMessage(
            {
              toolName: operation.toolName,
              input: operation.args,
              toolCallId: request.transcriptCallId ?? operation.toolCallId,
            },
            result,
            context.limits?.maxToolResultTokens,
          ),
        ];
        resumedToolOutcome = {
          requestId: request.requestId,
          toolName: operation.toolName,
          args: operation.args,
          toolCallId: operation.toolCallId,
          result,
          failed,
        };
      }
      // The operation has now run (or been denied). The request is finished, so release
      // it — `recordSignalDelivery` deliberately left it set to survive a crash here.
      deps.runState.waitingFor = request.resumes;
      deps.runState.updatedAt = Date.now();
      await deps.runStore.putRunState(deps.runState);
      return request.resumes ? context.resumePendingInterrupt(def) : resumedToolOutcome;
    },
    now: () => readClock('now', consumeCallsite(), clock.now) as Promise<number>,
    uuid: () => readClock('uuid', consumeCallsite(), clock.uuid) as Promise<string>,
  };
  return context;
}

export async function createRunContext(deps: CtxDeps): Promise<RunContext> {
  const steps = deps.steps.length > 0 ? deps.steps : await deps.runStore.getSteps(deps.runState.runId);
  return contextFromSnapshot({ ...deps, steps });
}
