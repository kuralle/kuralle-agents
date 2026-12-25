/**
 * Conversational Harness vNext — Minimal Spike Prototype (~250 lines).
 *
 * Demonstrates:
 *  1. Zero NLP regexes / zero fixed wordlists — LLM owns 100% of language & nuance.
 *  2. Guarded Procedures (Zod state schema + tool preconditions + turn-boundary confirmation latch).
 *  3. Unbroken prompt-cache prefix: [tools, stableSystem[0]] is byte-identical on every turn.
 *  4. Single streaming loop (no cold-cache pre-classifiers, no prose-discarding silent extraction).
 *  5. Durable effect journal (read / idempotent_write / non_idempotent_write + UncertainEffectError).
 *  6. Cloudflare DO-shaped atomic storage: 1 synchronous transactionSync commit per checkpoint + stash().
 */

import { streamText, type LanguageModel, type ModelMessage, type SystemModelMessage, type ToolSet } from '../../../packages/core/node_modules/ai/dist/index.js';
import { z } from '../../../packages/core/node_modules/zod/index.js';
import { applyPromptCache } from '../../../packages/core/src/runtime/promptCache.js';

export type EffectClass = 'read' | 'idempotent_write' | 'non_idempotent_write';
export type EffectStatus = 'reserved' | 'dispatched' | 'committed' | 'unknown';

export interface EffectRecord {
  effectId: string;
  toolName: string;
  effectClass: EffectClass;
  status: EffectStatus;
  result?: unknown;
  updatedAt: number;
}

export class UncertainEffectError extends Error {
  constructor(
    public readonly toolName: string,
    public readonly effectId: string,
  ) {
    super(`Uncertain non-idempotent effect "${toolName}" (${effectId}); reconciliation required before retry.`);
    this.name = 'UncertainEffectError';
  }
}

export interface GuardedAction<TState extends Record<string, unknown>> {
  description: string;
  input?: z.ZodObject<z.ZodRawShape>;
  /** Pure deterministic precondition checked at the tool boundary before execute(). */
  canRun?: (state: Partial<TState>) => true | string;
  /** Enforces a turn-boundary confirmation latch: summary must be shown on a prior turn after last state edit. */
  requiresConfirmation?: boolean;
  effect: EffectClass;
  completesProcedure?: boolean;
  execute: (ctx: {
    state: TState;
    input: Record<string, unknown>;
    effectId: string;
  }) => Promise<unknown>;
}

export interface ProcedureDefinition<TState extends Record<string, unknown> = Record<string, unknown>> {
  id: string;
  description: string;
  stateSchema: z.ZodObject<z.ZodRawShape>;
  required?: readonly string[];
  instructions: string;
  actions: Record<string, GuardedAction<TState>>;
}

export interface DomainTool {
  name: string;
  description: string;
  input: z.ZodObject<z.ZodRawShape>;
  effect: EffectClass;
  execute: (input: Record<string, unknown>, ctx: { effectId: string }) => Promise<unknown>;
}

export interface HarnessAgentConfig {
  id: string;
  instructions: string;
  model: LanguageModel;
  tools?: Record<string, DomainTool>;
  procedures?: ProcedureDefinition<any>[];
  handoffs?: Array<{ id: string; description: string }>;
}

export interface ProcedureRuntimeState {
  id: string;
  values: Record<string, unknown>;
  stateHash: string;
  lastModifiedTurn: number;
  summaryShownForHash?: string;
  completed?: boolean;
}

export interface PersistedHarnessState {
  sessionId: string;
  turnCount: number;
  activeAgentId: string;
  procedures: Record<string, ProcedureRuntimeState>;
  messages: ModelMessage[];
  updatedAt: number;
}

export interface FiberCheckpoint {
  version: 1;
  turnId: string;
  turnCount: number;
  activeAgentId: string;
  activeProcedures: string[];
  lastEffectId?: string;
}

/**
 * Synchronous atomic storage contract matching Cloudflare DO SQLite (`ctx.storage.transactionSync`).
 * Every turn/effect checkpoint is 1 synchronous atomic commit — zero network hops, zero CAS loops.
 */
export interface AtomicHarnessStore {
  loadState(sessionId: string): PersistedHarnessState | null;
  getEffect(sessionId: string, effectId: string): EffectRecord | null;
  listEffects(sessionId: string): EffectRecord[];
  /** Single atomic transaction (maps 1:1 to Cloudflare `ctx.storage.transactionSync`). */
  transactionSync<T>(fn: (tx: AtomicTx) => T): T;
  /** Maps 1:1 to `AIChatAgent.stash(checkpoint)` for fiber eviction recovery. */
  stash?(checkpoint: FiberCheckpoint): void;
}

export interface AtomicTx {
  saveState(state: PersistedHarnessState): void;
  upsertEffect(sessionId: string, record: EffectRecord): void;
}

export class InMemoryDoStore implements AtomicHarnessStore {
  private states = new Map<string, PersistedHarnessState>();
  private effects = new Map<string, Map<string, EffectRecord>>();
  /** Simulates Cloudflare DO warm isolate memory: hydrated once per DO wake, zero SQL reads on warm turns. */
  private warmHydrated = new Set<string>();
  public reads = 0;
  public writes = 0;
  public transactions = 0;
  public stashed: FiberCheckpoint[] = [];

  private ensureHydrated(sessionId: string): void {
    if (!this.warmHydrated.has(sessionId)) {
      this.reads++; // 1 SQL read on DO cold wake (loads state + effects together)
      this.warmHydrated.add(sessionId);
    }
  }

  /** Simulate a Durable Object eviction / cold restart (clears warm memory, keeps SQLite storage). */
  simulateEviction(): void {
    this.warmHydrated.clear();
  }

  loadState(sessionId: string): PersistedHarnessState | null {
    this.ensureHydrated(sessionId);
    const s = this.states.get(sessionId);
    return s ? structuredClone(s) : null;
  }

  getEffect(sessionId: string, effectId: string): EffectRecord | null {
    this.ensureHydrated(sessionId);
    const rec = this.effects.get(sessionId)?.get(effectId);
    return rec ? structuredClone(rec) : null;
  }

  listEffects(sessionId: string): EffectRecord[] {
    this.ensureHydrated(sessionId);
    const map = this.effects.get(sessionId);
    return map ? [...map.values()].map((r) => structuredClone(r)) : [];
  }

  transactionSync<T>(fn: (tx: AtomicTx) => T): T {
    this.transactions++;
    const pendingStates = new Map<string, PersistedHarnessState>();
    const pendingEffects: Array<{ sessionId: string; record: EffectRecord }> = [];
    const result = fn({
      saveState: (state) => {
        pendingStates.set(state.sessionId, structuredClone(state));
      },
      upsertEffect: (sessionId, record) => {
        pendingEffects.push({ sessionId, record: structuredClone(record) });
      },
    });
    // Commit atomically only if fn() did not throw
    for (const [id, st] of pendingStates) {
      this.writes++;
      this.states.set(id, st);
    }
    for (const { sessionId, record } of pendingEffects) {
      this.writes++;
      let map = this.effects.get(sessionId);
      if (!map) {
        map = new Map();
        this.effects.set(sessionId, map);
      }
      map.set(record.effectId, record);
    }
    return result;
  }

  stash(checkpoint: FiberCheckpoint): void {
    this.stashed.push(structuredClone(checkpoint));
  }
}

function fnv1a(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
}

function missingFields(proc: ProcedureDefinition, values: Record<string, unknown>): string[] {
  const required = proc.required ?? Object.keys(proc.stateSchema.shape);
  return required.filter((k) => {
    const v = values[k];
    return v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
  });
}

function buildPartialSchema(schema: z.ZodObject<z.ZodRawShape>): z.ZodObject<z.ZodRawShape> {
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [key, field] of Object.entries(schema.shape)) {
    shape[key] = (field as z.ZodTypeAny).optional().nullable();
  }
  return z.object(shape);
}

const PARALLEL_TOOL_RULE =
  'Tool use: call independent tools together in one response so they run in parallel in a single round-trip. ' +
  'Always respond naturally in the exact language and script the user used.';

export interface CompiledAgentHarness {
  readonly agent: HarnessAgentConfig;
  readonly stableSystem: readonly SystemModelMessage[];
  readonly toolDeclarations: ToolSet;
  readonly stablePrefixHash: string;
  readonly toolsHash: string;
  readonly proceduresById: ReadonlyMap<string, ProcedureDefinition>;
}

/**
 * Compile an agent ONCE (cached per Cloudflare Durable Object instance).
 * Produces a byte-stable [tools, stableSystem[0]] prefix that NEVER changes across turns.
 */
export function compileHarness(agent: HarnessAgentConfig): CompiledAgentHarness {
  const procedures = agent.procedures ?? [];
  const proceduresById = new Map(procedures.map((p) => [p.id, p]));

  const procCatalog = procedures.length
    ? '\n\nAvailable Procedures:\n' + procedures.map((p) => `- ${p.id}: ${p.description}`).join('\n')
    : '';
  const handoffCatalog = agent.handoffs?.length
    ? '\n\nSpecialist Agents (use transfer_to_agent when appropriate):\n' +
      agent.handoffs.map((h) => `- ${h.id}: ${h.description}`).join('\n')
    : '';

  const stableSystem: SystemModelMessage[] = [
    {
      role: 'system',
      content: `${agent.instructions}\n\n${PARALLEL_TOOL_RULE}${procCatalog}${handoffCatalog}`.trim(),
    },
  ];

  // Build ONE sorted, immutable declaration-only tool surface (never swapped between turns!)
  const rawDeclarations: Record<string, { description: string; inputSchema: z.ZodTypeAny }> = {};

  for (const [name, tool] of Object.entries(agent.tools ?? {})) {
    rawDeclarations[name] = { description: tool.description, inputSchema: tool.input };
  }

  for (const proc of procedures) {
    rawDeclarations[`${proc.id}__update`] = {
      description:
        `Update or correct validated fields for procedure "${proc.id}" (${proc.description}). ` +
        `Pass only fields explicitly stated or corrected by the user; set a field to null to clear it.`,
      inputSchema: buildPartialSchema(proc.stateSchema),
    };

    for (const [actionName, action] of Object.entries(proc.actions)) {
      const actionShape: z.ZodRawShape = {
        ...(action.input ? action.input.shape : {}),
        // Allow supplying final field updates atomically with the action (saves a full LLM round-trip!)
        // When `requiresConfirmation` is true, any state change still resets the turn-boundary latch!
        ...buildPartialSchema(proc.stateSchema).shape,
      };
      rawDeclarations[`${proc.id}__${actionName}`] = {
        description:
          `${action.description} (Guarded action on procedure "${proc.id}". ` +
          `May include any newly stated procedure fields in the same call. ` +
          `${action.requiresConfirmation ? 'Requires customer confirmation after presenting a summary. ' : ''}` +
          `Harness enforces schema and preconditions automatically.)`,
        inputSchema: z.object(actionShape),
      };
    }
  }

  if (agent.handoffs?.length) {
    const ids = agent.handoffs.map((h) => h.id) as [string, ...string[]];
    rawDeclarations.transfer_to_agent = {
      description: 'Transfer conversation silently to a specialist agent. Do not announce the transfer.',
      inputSchema: z.object({
        targetAgentId: z.enum(ids),
        reason: z.string(),
      }),
    };
  }

  const sortedEntries = Object.entries(rawDeclarations).sort(([a], [b]) => a.localeCompare(b));
  const toolDeclarations = Object.fromEntries(sortedEntries) as unknown as ToolSet;
  const toolsHash = fnv1a(sortedEntries.map(([k, v]) => `${k}:${v.description}`).join('\n'));
  const stablePrefixHash = fnv1a(`${stableSystem[0]!.content}\u0000${toolsHash}`);

  return {
    agent,
    stableSystem,
    toolDeclarations,
    stablePrefixHash,
    toolsHash,
    proceduresById,
  };
}

function projectVolatileState(
  compiled: CompiledAgentHarness,
  state: PersistedHarnessState,
  currentTurn: number,
): string | undefined {
  const blocks: string[] = [];
  for (const proc of compiled.proceduresById.values()) {
    const rt = state.procedures[proc.id];
    if (!rt || rt.completed) continue;
    const missing = missingFields(proc, rt.values);
    const blockedLines: string[] = [];

    for (const [actionName, action] of Object.entries(proc.actions)) {
      const reasons: string[] = [];
      if (missing.length > 0) reasons.push(`missing required fields: ${missing.join(', ')}`);
      const parsed = proc.stateSchema.safeParse(rt.values);
      if (!parsed.success) {
        reasons.push(`invalid fields: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`);
      }
      if (action.canRun) {
        const verdict = action.canRun(rt.values);
        if (verdict !== true) reasons.push(verdict);
      }
      if (action.requiresConfirmation) {
        const readyToConfirm =
          rt.summaryShownForHash === rt.stateHash && currentTurn > rt.lastModifiedTurn;
        if (!readyToConfirm) {
          reasons.push('awaiting customer confirmation after presenting summary');
        }
      }
      if (reasons.length > 0) {
        blockedLines.push(`  - ${proc.id}__${actionName}: BLOCKED (${reasons.join('; ')})`);
      } else {
        blockedLines.push(`  - ${proc.id}__${actionName}: READY`);
      }
    }

    blocks.push(
      [
        `[Active Procedure: ${proc.id}]`,
        `SOP: ${proc.instructions}`,
        `Validated State: ${JSON.stringify(rt.values)}`,
        `Missing Required Fields: ${JSON.stringify(missing)}`,
        `Actions:\n${blockedLines.join('\n')}`,
      ].join('\n'),
    );
  }
  return blocks.length ? blocks.join('\n\n') : undefined;
}

export interface TurnTelemetry {
  turnId: string;
  modelCalls: number;
  firstTextMs?: number;
  totalMs: number;
  stablePrefixHash: string;
  toolsHash: string;
  toolCalls: Array<{ name: string; input: unknown; result: unknown; replayed?: boolean }>;
  handoffTo?: string;
}

export interface RunTurnResult {
  text: string;
  state: PersistedHarnessState;
  telemetry: TurnTelemetry;
}

/**
 * Single-loop Conversational Harness runner.
 * Zero regexes. Zero pre-classifiers. Zero silent extraction. One atomic commit per checkpoint/turn.
 */
export async function runHarnessTurn(args: {
  agents: ReadonlyMap<string, CompiledAgentHarness>;
  defaultAgentId: string;
  store: AtomicHarnessStore;
  sessionId: string;
  input: string;
  turnId?: string;
  maxSteps?: number;
  /** Optional hook to simulate a crash right after dispatch before finalization (for recovery tests). */
  faultInjectAfterDispatch?: (toolName: string, effectId: string) => void;
  onTextDelta?: (delta: string) => void;
}): Promise<RunTurnResult> {
  const start = performance.now();
  const turnId = args.turnId ?? globalThis.crypto.randomUUID();
  const maxSteps = args.maxSteps ?? 6;

  // 1. Single synchronous read (0 network hops on DO SQLite)
  let state = args.store.loadState(args.sessionId) ?? {
    sessionId: args.sessionId,
    turnCount: 0,
    activeAgentId: args.defaultAgentId,
    procedures: {},
    messages: [],
    updatedAt: Date.now(),
  };

  // Recovery guard: refuse to proceed over an unresolved `unknown` non-idempotent write
  for (const eff of args.store.listEffects(args.sessionId)) {
    if (eff.status === 'unknown') {
      throw new UncertainEffectError(eff.toolName, eff.effectId);
    }
  }

  state.turnCount += 1;
  const currentTurn = state.turnCount;
  state.messages = [...state.messages, { role: 'user', content: args.input }];

  let modelCalls = 0;
  let firstTextMs: number | undefined;
  let finalText = '';
  const toolCalls: TurnTelemetry['toolCalls'] = [];
  let handoffTo: string | undefined;

  // Outer loop handles silent specialist handoffs without extra classifier calls
  for (let hop = 0; hop < 3; hop++) {
    const compiled = args.agents.get(state.activeAgentId);
    if (!compiled) throw new Error(`Unknown agent: ${state.activeAgentId}`);

    let stepMessages: ModelMessage[] = [...state.messages];
    let stepHandoff: string | undefined;

    for (let step = 0; step < maxSteps; step++) {
      const volatile = projectVolatileState(compiled, state, currentTurn);
      const cached = applyPromptCache({
        model: compiled.agent.model,
        sessionId: args.sessionId,
        messages: stepMessages,
        tools: compiled.toolDeclarations,
        stableSystem: [...compiled.stableSystem],
        volatileSystemBlocks: volatile ? [volatile] : [],
      });

      modelCalls++;
      const res = streamText({
        model: compiled.agent.model,
        system: cached.system,
        messages: cached.messages,
        tools: cached.tools,
        providerOptions: cached.providerOptions,
      });

      for await (const part of res.stream) {
        if (part.type === 'text-delta' && part.text) {
          firstTextMs ??= performance.now() - start;
          finalText += part.text;
          args.onTextDelta?.(part.text);
        }
        if (part.type === 'error') throw part.error;
      }

      const doneStep = await res.finalStep;
      if (doneStep.finishReason !== 'tool-calls' || !doneStep.toolCalls.length) {
        break;
      }

      // Execute state-update tools first so an in-step [update, action] batch sees the updated state,
      // while independent domain tools execute in parallel.
      const indexed = doneStep.toolCalls.map((call, idx) => ({ call, idx }));
      const updates = indexed.filter(({ call }) => call.toolName.endsWith('__update'));
      const others = indexed.filter(({ call }) => !call.toolName.endsWith('__update'));
      const orderedResults = new Array<{ call: (typeof doneStep.toolCalls)[number]; result: unknown }>(
        doneStep.toolCalls.length,
      );

      for (const { call, idx } of updates) {
        const callInput = (call.input ?? {}) as Record<string, unknown>;
        const effectId = `${args.sessionId}:t${currentTurn}:s${step}:i${idx}:${call.toolName}:${fnv1a(stableJson(callInput))}`;
        const outcome = await executeHarnessTool({
          compiled,
          state,
          store: args.store,
          sessionId: args.sessionId,
          turnId,
          currentTurn,
          toolName: call.toolName,
          input: callInput,
          effectId,
          faultInjectAfterDispatch: args.faultInjectAfterDispatch,
        });
        toolCalls.push({ name: call.toolName, input: callInput, result: outcome.result, replayed: outcome.replayed });
        orderedResults[idx] = { call, result: outcome.result };
      }

      await Promise.all(
        others.map(async ({ call, idx }) => {
          const callInput = (call.input ?? {}) as Record<string, unknown>;
          const effectId = `${args.sessionId}:t${currentTurn}:s${step}:i${idx}:${call.toolName}:${fnv1a(stableJson(callInput))}`;
          const outcome = await executeHarnessTool({
            compiled,
            state,
            store: args.store,
            sessionId: args.sessionId,
            turnId,
            currentTurn,
            toolName: call.toolName,
            input: callInput,
            effectId,
            faultInjectAfterDispatch: args.faultInjectAfterDispatch,
          });
          toolCalls.push({ name: call.toolName, input: callInput, result: outcome.result, replayed: outcome.replayed });
          if (outcome.handoffTo) stepHandoff = outcome.handoffTo;
          orderedResults[idx] = { call, result: outcome.result };
        }),
      );
      const results = orderedResults;

      if (stepHandoff) {
        state.activeAgentId = stepHandoff;
        handoffTo = stepHandoff;
        break;
      }

      // Append assistant tool-call message + tool results to in-turn context
      stepMessages = [
        ...stepMessages,
        ...doneStep.response.messages,
        {
          role: 'tool',
          content: results.map(({ call, result }) => ({
            type: 'tool-result' as const,
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            output: { type: 'json' as const, value: result as any },
          })),
        },
      ];
    }

    if (!stepHandoff) break;
  }

  // Stamp turn-boundary confirmation latch: if assistant spoke, user has now seen current state!
  if (finalText.trim()) {
    state.messages = [...state.messages, { role: 'assistant', content: finalText }];
    for (const proc of Object.values(state.procedures)) {
      if (!proc.completed) {
        proc.summaryShownForHash = proc.stateHash;
      }
    }
  }

  state.updatedAt = Date.now();
  // 2. Single synchronous atomic commit at turn close (maps 1:1 to DO transactionSync)
  args.store.transactionSync((tx) => {
    tx.saveState(state);
  });

  const finalCompiled = args.agents.get(state.activeAgentId)!;
  return {
    text: finalText,
    state,
    telemetry: {
      turnId,
      modelCalls,
      firstTextMs,
      totalMs: performance.now() - start,
      stablePrefixHash: finalCompiled.stablePrefixHash,
      toolsHash: finalCompiled.toolsHash,
      toolCalls,
      handoffTo,
    },
  };
}

/**
 * Simulated `AIChatAgent.onChatRecovery()` hook for Cloudflare DO crash/eviction recovery.
 * Marks any unfinalized `non_idempotent_write` as `unknown` so it can NEVER be blindly retried,
 * while leaving `committed` effects ready for instant replay.
 */
export function recoverInterruptedEffects(store: AtomicHarnessStore, sessionId: string): {
  uncertain: EffectRecord[];
  committed: EffectRecord[];
} {
  const all = store.listEffects(sessionId);
  const uncertain: EffectRecord[] = [];
  const committed: EffectRecord[] = [];

  store.transactionSync((tx) => {
    for (const eff of all) {
      if (eff.status === 'committed') {
        committed.push(eff);
      } else if (eff.status === 'dispatched' && eff.effectClass === 'non_idempotent_write') {
        const marked: EffectRecord = { ...eff, status: 'unknown', updatedAt: Date.now() };
        tx.upsertEffect(sessionId, marked);
        uncertain.push(marked);
      }
    }
  });

  return { uncertain, committed };
}

async function executeHarnessTool(args: {
  compiled: CompiledAgentHarness;
  state: PersistedHarnessState;
  store: AtomicHarnessStore;
  sessionId: string;
  turnId: string;
  currentTurn: number;
  toolName: string;
  input: Record<string, unknown>;
  effectId: string;
  faultInjectAfterDispatch?: (toolName: string, effectId: string) => void;
}): Promise<{ result: unknown; replayed?: boolean; handoffTo?: string }> {
  const { compiled, state, store, sessionId, turnId, currentTurn, toolName, input, effectId } = args;

  // 1. Transfer tool
  if (toolName === 'transfer_to_agent') {
    const target = String(input.targetAgentId ?? '');
    if (!compiled.agent.handoffs?.some((h) => h.id === target)) {
      return { result: { ok: false, error: `Invalid transfer target "${target}"` } };
    }
    return { result: { ok: true, transferredTo: target }, handoffTo: target };
  }

  // 2. Procedure state update (`<procId>__update`)
  if (toolName.endsWith('__update')) {
    const procId = toolName.slice(0, -'__update'.length);
    const proc = compiled.proceduresById.get(procId);
    if (!proc) return { result: { ok: false, error: `Unknown procedure "${procId}"` } };

    const existing: ProcedureRuntimeState = state.procedures[procId] ?? {
      id: procId,
      values: {},
      stateHash: '',
      lastModifiedTurn: currentTurn,
    };

    const candidate = { ...existing.values };
    const fieldErrors: Record<string, string> = {};

    for (const [k, v] of Object.entries(input)) {
      if (v === undefined) continue;
      if (v === null) {
        delete candidate[k];
        continue;
      }
      const fieldSchema = proc.stateSchema.shape[k] as z.ZodTypeAny | undefined;
      if (!fieldSchema) {
        fieldErrors[k] = 'unknown field';
        continue;
      }
      const check = fieldSchema.safeParse(v);
      if (!check.success) {
        fieldErrors[k] = check.error.issues.map((i) => i.message).join('; ');
      } else {
        candidate[k] = check.data;
      }
    }

    const nextHash = fnv1a(stableJson(candidate));
    const changed = nextHash !== existing.stateHash;
    state.procedures[procId] = {
      ...existing,
      values: candidate,
      stateHash: nextHash,
      completed: false,
      lastModifiedTurn: changed ? currentTurn : existing.lastModifiedTurn,
      summaryShownForHash: changed ? undefined : existing.summaryShownForHash,
    };

    const missing = missingFields(proc, candidate);
    return {
      result: {
        ok: Object.keys(fieldErrors).length === 0,
        procedure: procId,
        state: candidate,
        missing,
        ...(Object.keys(fieldErrors).length > 0 ? { rejectedFields: fieldErrors } : {}),
      },
    };
  }

  // 3. Guarded procedure action (`<procId>__<actionName>`)
  const sep = toolName.indexOf('__');
  if (sep > 0) {
    const procId = toolName.slice(0, sep);
    const actionName = toolName.slice(sep + 2);
    const proc = compiled.proceduresById.get(procId);
    const action = proc?.actions[actionName];
    if (proc && action) {
      // Merge any procedure fields supplied alongside the action call (validating via Zod & updating latch!)
      const existing: ProcedureRuntimeState = state.procedures[procId] ?? {
        id: procId,
        values: {},
        stateHash: '',
        lastModifiedTurn: currentTurn,
      };
      const candidate = { ...existing.values };
      const fieldErrors: Record<string, string> = {};
      const actionInput: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(input)) {
        if (k in proc.stateSchema.shape) {
          if (v === undefined) continue;
          if (v === null) {
            delete candidate[k];
            continue;
          }
          const check = (proc.stateSchema.shape[k] as z.ZodTypeAny).safeParse(v);
          if (!check.success) fieldErrors[k] = check.error.issues.map((i) => i.message).join('; ');
          else candidate[k] = check.data;
        } else {
          actionInput[k] = v;
        }
      }
      const nextHash = fnv1a(stableJson(candidate));
      const changed = nextHash !== existing.stateHash;
      const rt: ProcedureRuntimeState = {
        ...existing,
        values: candidate,
        stateHash: nextHash,
        completed: false,
        lastModifiedTurn: changed ? currentTurn : existing.lastModifiedTurn,
        summaryShownForHash: changed ? undefined : existing.summaryShownForHash,
      };
      state.procedures[procId] = rt;

      const values = rt.values;
      const missing = missingFields(proc, values);
      const parsed = proc.stateSchema.safeParse(values);

      // HARD TOOL-BOUNDARY ENFORCEMENT (never bypassable by prompt!)
      if (Object.keys(fieldErrors).length > 0 || missing.length > 0 || !parsed.success) {
        return {
          result: {
            ok: false,
            blocked: true,
            reason: 'Required procedure state is incomplete or invalid.',
            missing,
            ...(Object.keys(fieldErrors).length > 0 ? { rejectedFields: fieldErrors } : {}),
            ...(parsed.success ? {} : { issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) }),
          },
        };
      }
      if (action.canRun) {
        const verdict = action.canRun(parsed.data);
        if (verdict !== true) {
          return { result: { ok: false, blocked: true, reason: verdict } };
        }
      }
      if (action.requiresConfirmation) {
        const confirmed =
          rt.summaryShownForHash === rt.stateHash &&
          currentTurn > rt.lastModifiedTurn;
        if (!confirmed) {
          return {
            result: {
              ok: false,
              blocked: true,
              reason:
                'Confirmation required: present the current summary to the user first and wait for their reply before executing.',
              state: parsed.data,
            },
          };
        }
      }

      const out = await runDurableEffect({
        store,
        sessionId,
        turnId,
        state,
        effectId,
        toolName,
        effectClass: action.effect,
        faultInjectAfterDispatch: args.faultInjectAfterDispatch,
        run: () => action.execute({ state: parsed.data, input: actionInput, effectId }),
      });

      if (action.completesProcedure) {
        rt.completed = true;
      }
      return out;
    }
  }

  // 4. Ordinary domain tool (runs through durable effect journal)
  const domainTool = compiled.agent.tools?.[toolName];
  if (!domainTool) {
    return { result: { ok: false, error: `Tool "${toolName}" does not exist` } };
  }
  const parsed = domainTool.input.safeParse(input);
  if (!parsed.success) {
    return { result: { ok: false, error: parsed.error.issues.map((i) => i.message).join('; ') } };
  }
  return runDurableEffect({
    store,
    sessionId,
    turnId,
    state,
    effectId,
    toolName,
    effectClass: domainTool.effect,
    faultInjectAfterDispatch: args.faultInjectAfterDispatch,
    run: () => domainTool.execute(parsed.data, { effectId }),
  });
}

async function runDurableEffect(args: {
  store: AtomicHarnessStore;
  sessionId: string;
  turnId: string;
  state: PersistedHarnessState;
  effectId: string;
  toolName: string;
  effectClass: EffectClass;
  faultInjectAfterDispatch?: (toolName: string, effectId: string) => void;
  run: () => Promise<unknown>;
}): Promise<{ result: unknown; replayed?: boolean }> {
  const { store, sessionId, turnId, state, effectId, toolName, effectClass } = args;

  // Replay committed result if already executed
  const existing = store.getEffect(sessionId, effectId);
  if (existing?.status === 'committed') {
    return { result: existing.result, replayed: true };
  }
  if (existing?.status === 'unknown') {
    throw new UncertainEffectError(toolName, effectId);
  }
  if (existing?.status === 'dispatched' && effectClass === 'non_idempotent_write') {
    throw new UncertainEffectError(toolName, effectId);
  }

  // Reserve + mark dispatched atomically ONLY for writes (reads need zero pre-write journal!)
  if (effectClass !== 'read') {
    store.transactionSync((tx) => {
      tx.upsertEffect(sessionId, {
        effectId,
        toolName,
        effectClass,
        status: 'dispatched',
        updatedAt: Date.now(),
      });
    });
    store.stash?.({
      version: 1,
      turnId,
      turnCount: state.turnCount,
      activeAgentId: state.activeAgentId,
      activeProcedures: Object.keys(state.procedures).filter((k) => !state.procedures[k]!.completed),
      lastEffectId: effectId,
    });
  }

  const result = await args.run();

  // Optional crash injection between external commit and journal finalization
  args.faultInjectAfterDispatch?.(toolName, effectId);

  // Finalize durably for writes
  if (effectClass !== 'read') {
    store.transactionSync((tx) => {
      tx.upsertEffect(sessionId, {
        effectId,
        toolName,
        effectClass,
        status: 'committed',
        result,
        updatedAt: Date.now(),
      });
    });
  }

  return { result, replayed: false };
}
