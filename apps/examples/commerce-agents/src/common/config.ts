import { MAX_FENCED_CHARS } from './fencing.js';

// The config fields both roles share. Fields marked (prompt) render into the static prompt or
// the tool list, so they are constant within a deployment; the rest steer the host only.
export interface BaseAgentConfig {
  brandName: string; // (prompt)
  assistantName: string; // (prompt)
  brandVoice: string; // (prompt)
  /** Runaway guard on the model/tool loop. */
  maxToolIterations: number;
  enableMemory: boolean;
  memoryTierOneCap: number;
  memoryBlockedPatterns: readonly string[];
  memoryRetentionDays?: number;
  maxContextChars: number;
  maxSearchResults: number;
  maxFencedChars: number;
}

export const BASE_CONFIG_DEFAULTS: BaseAgentConfig = {
  brandName: 'the store',
  assistantName: 'the assistant',
  brandVoice: 'plain and specific',
  maxToolIterations: 8,
  enableMemory: true,
  memoryTierOneCap: 8,
  memoryBlockedPatterns: [],
  maxContextChars: 2000,
  maxSearchResults: 8,
  maxFencedChars: MAX_FENCED_CHARS,
};

export function clampLimit(raw: unknown, fallback: number, ceiling: number): number {
  const parsed = Number(raw);
  const value = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
  return Math.max(1, Math.min(value, ceiling));
}
