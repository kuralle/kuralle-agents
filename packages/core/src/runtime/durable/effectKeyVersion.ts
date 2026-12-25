import type { RunState, StepRecord } from './types.js';

export const FLOW_NAME_EFFECT_KEY_VERSION = 1;
export const EFFECT_KEY_VERSION = 2;

export function isResumableEffectKeyVersion(version: number | undefined): boolean {
  return version === EFFECT_KEY_VERSION || version === FLOW_NAME_EFFECT_KEY_VERSION;
}

export function shouldAdoptCurrentEffectKeyVersion(run: RunState, _steps: StepRecord[]): boolean {
  return run.effectKeyVersion !== EFFECT_KEY_VERSION;
}

export function assertResumableEffectKeys(_run: RunState, _steps: StepRecord[]): void {
  // Without DAG flow rebasing, conversation effect keys are scoped by logical run epoch.
}
