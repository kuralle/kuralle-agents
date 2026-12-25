import type { RunContext } from '../../../types/run-context.js';

export type StreamMode = 'token' | 'sentence' | 'turn';

export function resolveStreamMode(ctx: RunContext): StreamMode {
  const grans = [
    ...(ctx.outputProcessors ?? []).map((p) => p.streamGranularity ?? 'turn'),
    ...(ctx.validationPolicies ?? []).map((p) => p.streamGranularity ?? 'turn'),
  ];
  if (grans.includes('turn')) return 'turn';
  if (grans.includes('sentence')) return 'sentence';
  return 'token';
}
