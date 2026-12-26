import { z } from 'zod';
import type { AnyTool } from '../types/effectTool.js';
import type { ToolContext } from '../types/run-context.js';
import { defineTool } from '../tools/effect/defineTool.js';

export type EffectClass = 'read' | 'idempotent_write' | 'non_idempotent_write';

export interface GuardedAction<TState extends Record<string, unknown> = Record<string, unknown>> {
  description: string;
  /** Optional extra input parameters beyond the procedure's state fields. */
  input?: z.ZodObject<z.ZodRawShape>;
  /** Pure deterministic precondition checked at the tool boundary before execute(). */
  canRun?(state: Partial<TState>): true | string;
  /**
   * Enforces a turn-boundary confirmation latch: the harness deterministically blocks execution
   * unless a summary of the current state hash was presented to the user on an earlier turn
   * (`summaryShownForHash === stateHash && currentTurn > lastModifiedTurn`).
   * Zero wordlists, 100% multilingual, and impossible for the model to self-confirm in one turn.
   */
  requiresConfirmation?: boolean;
  /** Explicit durability class for the effect journal. Default: 'idempotent_write'. */
  effect?: EffectClass;
  /** Require explicit HITL approval via Policy before executing. */
  needsApproval?: boolean;
  /** If true, successful execution marks this procedure completed. */
  completesProcedure?: boolean;
  /** Deterministic business logic executed after all guards pass. */
  execute(ctx: {
    state: TState;
    input: Record<string, unknown>;
    toolCtx?: ToolContext;
  }): Promise<unknown>;
}

export interface ProcedureDefinition<TState extends Record<string, unknown> = Record<string, unknown>> {
  /** Unique procedure identifier (used as tool prefix `<id>__update` / `<id>__<action>`). */
  id: string;
  /** Short semantic description placed in the stable Level-1 catalog. */
  description: string;
  /** Zod object schema for the validated business state collected by this procedure. */
  stateSchema: z.ZodObject<z.ZodRawShape>;
  /** Explicit required field names (defaults to all non-optional keys of `stateSchema`). */
  required?: readonly string[];
  /** Concise SOP instructions, in the stable system head from the first turn. */
  instructions: string;
  /** Guarded business actions enforced deterministically at the tool boundary. */
  actions: Record<string, GuardedAction<TState>>;
}

export interface ProcedureRuntimeState {
  id: string;
  values: Record<string, unknown>;
  stateHash: string;
  lastModifiedTurn: number;
  summaryShownForHash?: string;
  executedActions?: string[];
  completed?: boolean;
}

export const PROCEDURES_STATE_KEY = '__procedures';
export const TURN_COUNTER_STATE_KEY = '__harnessTurn';

/** Declare a Guarded Procedure (state schema + tool preconditions + concise SOP). */
export function defineProcedure<TState extends Record<string, unknown>>(
  def: ProcedureDefinition<TState>,
): ProcedureDefinition<TState> {
  if (!def.id || !/^[a-zA-Z0-9_-]+$/.test(def.id)) {
    throw new Error(`Procedure id "${def.id}" must match /^[a-zA-Z0-9_-]+$/`);
  }
  return def;
}

export function readProceduresState(
  runState: Record<string, unknown>,
): Record<string, ProcedureRuntimeState> {
  const raw = runState[PROCEDURES_STATE_KEY];
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, ProcedureRuntimeState>;
  }
  const init: Record<string, ProcedureRuntimeState> = {};
  runState[PROCEDURES_STATE_KEY] = init;
  return init;
}

export function readProcedureValues(
  runState: Record<string, unknown>,
  procedureId: string,
): Record<string, unknown> {
  return readProceduresState(runState)[procedureId]?.values ?? {};
}

export function incrementHarnessTurn(runState: Record<string, unknown>): number {
  const prev = typeof runState[TURN_COUNTER_STATE_KEY] === 'number'
    ? (runState[TURN_COUNTER_STATE_KEY] as number)
    : 0;
  const next = prev + 1;
  runState[TURN_COUNTER_STATE_KEY] = next;
  return next;
}

export function readHarnessTurn(runState: Record<string, unknown>): number {
  return typeof runState[TURN_COUNTER_STATE_KEY] === 'number'
    ? (runState[TURN_COUNTER_STATE_KEY] as number)
    : 0;
}

/**
 * Call at turn close whenever user-facing assistant text was emitted.
 * Records that the user has now seen the current state hash of every active procedure,
 * unlocking `requiresConfirmation` actions on the NEXT user turn (unless state is edited again).
 */
export function stampProcedureSummariesShown(runState: Record<string, unknown>): void {
  const procs = readProceduresState(runState);
  for (const rt of Object.values(procs)) {
    if (!rt.completed && rt.stateHash) {
      rt.summaryShownForHash = rt.stateHash;
    }
  }
}

/** Level-1 procedure catalog placed in the byte-stable system head (never mutates per turn). */
export function renderProcedureCatalog(procedures: readonly ProcedureDefinition[]): string {
  if (!procedures.length) return '';
  const lines = procedures.map(
    (p) => `- ${p.id}: ${p.description}\n  Instructions: ${p.instructions}`,
  );
  return [
    'Available procedures (call <id>__update or <id>__<action> when relevant):',
    ...lines,
    'When the user supplies details for a procedure — especially before asking them to confirm — ' +
      'call `<id>__update` (or `<id>__<action>`) in that same turn so state and confirmation are tracked.',
  ].join('\n');
}

/** Compact volatile projection appended AFTER the prompt-cache breakpoint. */
export function projectProceduresPrompt(
  procedures: readonly ProcedureDefinition[],
  runState: Record<string, unknown>,
): string | undefined {
  if (!procedures.length) return undefined;
  const procsState = readProceduresState(runState);
  const currentTurn = readHarnessTurn(runState);
  const blocks: string[] = [];

  for (const proc of procedures) {
    const rt = procsState[proc.id];
    if (!rt || rt.completed) continue;

    const missing = computeMissingFields(proc, rt.values);
    const parsed = proc.stateSchema.safeParse(rt.values);
    const actionLines: string[] = [];

    for (const [actionName, action] of Object.entries(proc.actions)) {
      const reasons: string[] = [];
      if (missing.length > 0) reasons.push(`missing required fields: ${missing.join(', ')}`);
      if (!parsed.success) {
        reasons.push(`invalid fields: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`);
      }
      if (action.canRun) {
        const verdict = action.canRun(rt.values);
        if (verdict !== true) reasons.push(verdict);
      }
      if (action.requiresConfirmation) {
        const confirmed =
          rt.summaryShownForHash === rt.stateHash && currentTurn > rt.lastModifiedTurn;
        if (!confirmed) {
          reasons.push('present summary and wait for customer confirmation on next turn');
        }
      }
      const alreadyExecuted = (rt.executedActions ?? []).includes(actionName);
      actionLines.push(
        reasons.length > 0
          ? `  - ${proc.id}__${actionName}: BLOCKED — NOT EXECUTED (${reasons.join('; ')})`
          : alreadyExecuted
            ? `  - ${proc.id}__${actionName}: READY (already executed for current state)`
            : `  - ${proc.id}__${actionName}: READY — NOT EXECUTED YET (call this tool to execute; never claim done until the tool succeeds)`,
      );
    }

    blocks.push(
      [
        `[Active Procedure: ${proc.id}]`,
        `Validated State: ${JSON.stringify(rt.values)}`,
        `Missing Required Fields: ${JSON.stringify(missing)}`,
        `Executed Actions: ${JSON.stringify(rt.executedActions ?? [])}`,
        ...(actionLines.length ? [`Actions:\n${actionLines.join('\n')}`] : []),
      ].join('\n'),
    );
  }

  return blocks.length > 0 ? blocks.join('\n\n') : undefined;
}

/**
 * Compile a procedure's stable, immutable tool declarations.
 * Tools are NEVER added/removed mid-conversation so Anthropic/OpenAI prefix caches stay hot.
 */
export function buildProcedureTools(
  procedures: readonly ProcedureDefinition[],
  getRunState: () => Record<string, unknown>,
): Record<string, AnyTool> {
  const tools: Record<string, AnyTool> = {};

  for (const proc of procedures) {
    const updateName = `${proc.id}__update`;
    tools[updateName] = defineTool({
      name: updateName,
      description:
        `Update or correct validated fields for procedure "${proc.id}" (${proc.description}). ` +
        'Pass only fields explicitly provided or corrected by the user; pass null to clear a field.',
      input: buildNullablePartialSchema(proc.stateSchema),
      parallelSafe: false,
      replay: false,
      execute: async (rawInput) => {
        const runState = getRunState();
        const { rt, fieldErrors } = mergeProcedurePatch(proc, runState, rawInput as Record<string, unknown>);
        const missing = computeMissingFields(proc, rt.values);
        return {
          ok: Object.keys(fieldErrors).length === 0,
          procedure: proc.id,
          state: rt.values,
          missing,
          ...(Object.keys(fieldErrors).length > 0 ? { rejectedFields: fieldErrors } : {}),
        };
      },
    });

    for (const [actionName, action] of Object.entries(proc.actions)) {
      const toolName = `${proc.id}__${actionName}`;
      const mergedShape: z.ZodRawShape = {
        ...(action.input ? action.input.shape : {}),
        ...buildNullablePartialSchema(proc.stateSchema).shape,
      };
      const effect = action.effect ?? 'idempotent_write';
      tools[toolName] = defineTool({
        name: toolName,
        description:
          `${action.description} (Guarded action on procedure "${proc.id}". ` +
          'May include newly stated procedure fields in the same call. ' +
          `${action.requiresConfirmation ? 'Requires customer confirmation after presenting a summary. ' : ''}` +
          'Harness enforces schema and preconditions deterministically.)',
        input: z.object(mergedShape),
        needsApproval: action.needsApproval,
        retryPending: effect === 'read' || effect === 'idempotent_write',
        replay: effect !== 'read',
        execute: async (rawArgs, toolCtx) => {
          const runState = getRunState();
          const argsRecord = (rawArgs ?? {}) as Record<string, unknown>;
          const fieldPatch: Record<string, unknown> = {};
          const actionInput: Record<string, unknown> = {};

          for (const [k, v] of Object.entries(argsRecord)) {
            if (k in proc.stateSchema.shape) fieldPatch[k] = v;
            else actionInput[k] = v;
          }

          const { rt, fieldErrors } = mergeProcedurePatch(proc, runState, fieldPatch);
          const missing = computeMissingFields(proc, rt.values);
          const parsed = proc.stateSchema.safeParse(rt.values);

          if (Object.keys(fieldErrors).length > 0 || missing.length > 0 || !parsed.success) {
            return {
              ok: false,
              blocked: true,
              executed: false,
              reason: 'Action NOT executed. Required procedure state is incomplete or invalid.',
              missing,
              ...(Object.keys(fieldErrors).length > 0 ? { rejectedFields: fieldErrors } : {}),
              ...(parsed.success
                ? {}
                : { issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) }),
            };
          }

          if (action.canRun) {
            const verdict = action.canRun(parsed.data);
            if (verdict !== true) {
              return { ok: false, blocked: true, executed: false, reason: verdict };
            }
          }

          if (action.requiresConfirmation) {
            const currentTurn = readHarnessTurn(runState);
            const confirmed =
              rt.summaryShownForHash === rt.stateHash && currentTurn > rt.lastModifiedTurn;
            if (!confirmed) {
              return {
                ok: false,
                blocked: true,
                executed: false,
                reason:
                  'Action NOT executed. Confirmation required: present the current summary to the user first, wait for their reply, and then call this tool again to execute it.',
                state: parsed.data,
              };
            }
          }

          const result = await action.execute({
            state: parsed.data,
            input: actionInput,
            toolCtx,
          });
          const executed = new Set(rt.executedActions ?? []);
          executed.add(actionName);
          rt.executedActions = [...executed];
          if (action.completesProcedure) {
            rt.completed = true;
          }
          return result;
        },
      });
    }
  }

  return tools;
}

function mergeProcedurePatch(
  proc: ProcedureDefinition,
  runState: Record<string, unknown>,
  patch: Record<string, unknown>,
): { rt: ProcedureRuntimeState; fieldErrors: Record<string, string> } {
  const procs = readProceduresState(runState);
  const currentTurn = readHarnessTurn(runState);
  const existing: ProcedureRuntimeState = procs[proc.id] ?? {
    id: proc.id,
    values: {},
    stateHash: '',
    lastModifiedTurn: currentTurn,
  };
  const candidate = { ...existing.values };
  const fieldErrors: Record<string, string> = {};

  for (const [k, v] of Object.entries(patch)) {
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
  const rt: ProcedureRuntimeState = {
    ...existing,
    values: candidate,
    stateHash: nextHash,
    completed: false,
    executedActions: changed ? [] : (existing.executedActions ?? []),
    lastModifiedTurn: changed ? currentTurn : existing.lastModifiedTurn,
    summaryShownForHash: changed ? undefined : existing.summaryShownForHash,
  };
  procs[proc.id] = rt;
  return { rt, fieldErrors };
}

function computeMissingFields(
  proc: ProcedureDefinition,
  values: Record<string, unknown>,
): string[] {
  const required = proc.required ?? inferRequiredKeys(proc.stateSchema);
  return required.filter((k) => {
    const v = values[k];
    return v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
  });
}

function inferRequiredKeys(schema: z.ZodObject<z.ZodRawShape>): string[] {
  const keys: string[] = [];
  for (const [k, field] of Object.entries(schema.shape)) {
    const def = (field as unknown as { _zod?: { def?: { type?: string } } })._zod?.def;
    if (def?.type === 'optional' || def?.type === 'default') continue;
    keys.push(k);
  }
  return keys;
}

function buildNullablePartialSchema(schema: z.ZodObject<z.ZodRawShape>): z.ZodObject<z.ZodRawShape> {
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [key, field] of Object.entries(schema.shape)) {
    shape[key] = (field as z.ZodTypeAny).optional().nullable();
  }
  return z.object(shape);
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
}

function fnv1a(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}
