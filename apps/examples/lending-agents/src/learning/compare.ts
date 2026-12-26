import type { ScenarioResult } from '../evals/run-scenarios.js';

export interface Comparison {
  /** False when the proposed lessons do harm. */
  acceptable: boolean;
  reason: string;
  current: Summary;
  proposed: Summary;
}

interface Summary {
  passed: number;
  runs: number;
  average: number;
}

/** Judge scores vary between identical runs. A drop within this margin is treated as noise. */
const NOISE = 0.15;

/**
 * Lessons may reach a person for approval only if they break nothing the assistant can do today.
 * A scenario is broken when it passed most of its runs before and fails most of them now.
 */
export function compareRuns(current: ScenarioResult[], proposed: ScenarioResult[]): Comparison {
  const summaries = { current: summarise(current), proposed: summarise(proposed) };
  const broken = [...new Set(current.map((result) => result.name))].filter(
    (name) => passesMostly(current, name) && !passesMostly(proposed, name),
  );
  if (broken.length > 0) return { acceptable: false, reason: `No longer passes: ${broken.join('; ')}.`, ...summaries };

  const [before, after] = [summaries.current.average, summaries.proposed.average];
  if (after < before - NOISE) {
    return { acceptable: false, reason: `Average falls from ${before.toFixed(2)} to ${after.toFixed(2)}.`, ...summaries };
  }
  return { acceptable: true, reason: `Every scenario holds. Average ${after.toFixed(2)}, was ${before.toFixed(2)}.`, ...summaries };
}

function passesMostly(results: ScenarioResult[], name: string): boolean {
  const runs = results.filter((result) => result.name === name);
  return runs.filter((result) => result.passed).length * 2 > runs.length;
}

function summarise(results: ScenarioResult[]): Summary {
  return {
    passed: results.filter((result) => result.passed).length,
    runs: results.length,
    average: results.reduce((sum, result) => sum + result.overall, 0) / results.length,
  };
}
