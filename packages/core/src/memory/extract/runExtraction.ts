import type { RunState } from '../../runtime/durable/types.js';
import type { RunStore } from '../../runtime/durable/RunStore.js';
import { StaleWriteError } from '../../session/SessionStore.js';
import {
  detectTurnHadToolCalls,
  shouldExtract,
  type ExtractionConfig,
} from './trigger.js';

export function extractionSucceeded(result: {
  values: Record<string, unknown>;
  failures: Array<{ slug: string; error: string }>;
}): boolean {
  if (result.failures.length === 0) {
    return true;
  }
  return Object.keys(result.values).length > 0;
}

const PROGRESS_WRITE_ATTEMPTS = 5;

/**
 * Records how far extraction has read, on the run's current state.
 *
 * Extraction can finish after later turns have saved, so the state it started from is out of
 * date. Only `lastExtractedMessageCount` changes here, and it never moves backwards.
 *
 * A lease means a turn is running, possibly in another process. Writing now would make that turn's
 * save stale, so the count stays as it is and the next extraction reads those messages again.
 */
async function recordExtractedMessageCount(
  runStore: RunStore,
  runId: string,
  extractedMessageCount: number,
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    const latest = await runStore.getRunState(runId);
    if (!latest || latest.leaseHolder !== undefined) return;
    if ((latest.lastExtractedMessageCount ?? 0) >= extractedMessageCount) return;
    latest.lastExtractedMessageCount = extractedMessageCount;
    latest.updatedAt = Date.now();
    try {
      await runStore.putRunState(latest);
      return;
    } catch (error) {
      if (!(error instanceof StaleWriteError) || attempt >= PROGRESS_WRITE_ATTEMPTS) throw error;
    }
  }
}

export interface RunExtractionAtCloseOptions {
  runState: RunState;
  runStore: RunStore;
  config: ExtractionConfig;
  turnMessageBaseline: number;
  run: () => Promise<boolean>;
  trackBackground: (promise: Promise<void>) => void;
  /**
   * Runs the progress write of a background extraction between turns. A write in the middle of a
   * later turn makes that turn's own save stale. Not used when `blocking`, where this turn still
   * holds the conversation.
   */
  betweenTurns?: (write: () => Promise<void>) => Promise<void>;
}

/** Applies trigger policy at turn close; advances `lastExtractedMessageCount` on success. */
export async function runExtractionAtClose(
  options: RunExtractionAtCloseOptions,
): Promise<void> {
  const trigger = options.config.trigger;
  if (!trigger) {
    return;
  }

  const turnHadToolCalls = detectTurnHadToolCalls(
    options.runState.messages,
    options.turnMessageBaseline,
  );
  if (!shouldExtract(options.runState, trigger, turnHadToolCalls)) {
    return;
  }

  const { runId } = options.runState;
  const extractedMessageCount = options.runState.messages.length;
  const record = () => recordExtractedMessageCount(options.runStore, runId, extractedMessageCount);

  const promise = options
    .run()
    .then(async (success) => {
      if (!success) return;
      if (options.betweenTurns && !options.config.blocking) await options.betweenTurns(record);
      else await record();
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.warn('[Kuralle] extraction failed:', message);
    });

  if (options.config.blocking) {
    await promise;
  } else {
    options.trackBackground(promise);
  }
}
