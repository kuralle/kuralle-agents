import { createHash } from 'node:crypto';
import type { AnyTool } from '../../types/effectTool.js';

export function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, val) => {
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const record = val as Record<string, unknown>;
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(record).sort()) {
        sorted[key] = record[key];
      }
      return sorted;
    }
    return val;
  });
}

export function valueHash(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

export function logicalRunId(runId: string, runEpoch: number | undefined): string {
  return `${runId}#${runEpoch ?? 0}`;
}

export function idempotencyKey(runId: string, callsite: string, payload: unknown): string {
  const material = stableStringify({ runId, callsite, payload });
  return createHash('sha256').update(material).digest('hex');
}

export function toolEffectKey(
  runId: string,
  callsite: string,
  name: string,
  args: unknown,
  def?: AnyTool,
): string {
  return def?.idempotencyKey?.(args) ?? idempotencyKey(runId, callsite, { name, args });
}

const NON_REPLAY = ':nonreplay:';

/** A tool with `replay: false` gets a step of its own for every execution. */
export function nonReplayPrefix(effectKey: string): string {
  return `${effectKey}${NON_REPLAY}`;
}

/** The part of a tool's key that stays the same when the tool runs again. */
export function stableEffectKey(effectKey: string): string {
  return effectKey.split(NON_REPLAY)[0]!;
}

export function decisionKey(runId: string, ordinal: number): string {
  return idempotencyKey(runId, `model:${ordinal}`, 'decision');
}

export function pauseEffectKey(runId: string, callsite: string, name: string): string {
  return idempotencyKey(runId, callsite, name);
}

export function approvalEffectKey(
  runId: string,
  effectKey: string,
  name: string,
  args: unknown,
): string {
  return idempotencyKey(runId, 'approval', { effectKey, name, args });
}

export function clockEffectKey(runId: string, callsite: string, kind: 'now' | 'uuid'): string {
  return idempotencyKey(runId, callsite, kind);
}
