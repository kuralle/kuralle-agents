import { StaleWriteError } from '../../src/session/SessionStore.js';
import type { RunStore, StepFinalizePatch } from '../../src/runtime/durable/RunStore.js';
import type { RunState, StepRecord } from '../../src/runtime/durable/types.js';

type Versioned = RunState & { version?: number };

/** Compare-and-swap run store, with the same version rule as the Postgres and SQL stores. */
export class VersionedRunStore implements RunStore {
  private readonly runs = new Map<string, { state: RunState; version: number }>();
  private readonly steps = new Map<string, StepRecord[]>();

  async getRunState(runId: string): Promise<RunState | null> {
    const row = this.runs.get(runId);
    return row ? ({ ...structuredClone(row.state), version: row.version } as Versioned) : null;
  }

  async putRunState(state: RunState): Promise<void> {
    const { version: expected = 0, ...persisted } = state as Versioned;
    const current = this.runs.get(state.runId)?.version ?? 0;
    if (expected !== 0 && expected !== current) {
      throw new StaleWriteError(state.runId, expected, current);
    }
    this.runs.set(state.runId, { state: structuredClone(persisted) as RunState, version: current + 1 });
    (state as Versioned).version = current + 1;
  }

  async appendStep(runId: string, record: StepRecord): Promise<void> {
    this.steps.set(runId, [...(this.steps.get(runId) ?? []), structuredClone(record)]);
  }

  async finalizeStep(runId: string, key: string, patch: StepFinalizePatch): Promise<void> {
    Object.assign(this.steps.get(runId)!.find((step) => step.key === key)!, structuredClone(patch));
  }

  async getSteps(runId: string): Promise<StepRecord[]> {
    return structuredClone(this.steps.get(runId) ?? []);
  }

  async *listRuns() {}

  async deleteRun(runId: string): Promise<void> {
    this.runs.delete(runId);
    this.steps.delete(runId);
  }
}
