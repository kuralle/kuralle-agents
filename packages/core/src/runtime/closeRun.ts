import type { Session } from '../types/session.js';
import type { SessionStore } from '../session/SessionStore.js';
import type { Hooks } from '../types/hooks.js';
import type { RunContext } from '../types/run-context.js';
import type { RunState } from './durable/types.js';
import type { RunStore } from './durable/RunStore.js';
import { clearRunLease } from './durable/runLease.js';
import { mutateSessionWithRetry } from '../session/utils.js';
import { runHookSafely } from './runHookSafely.js';
import type { ExtractionConfig } from '../types/grounding.js';
import { runExtractionAtClose } from '../memory/extract/runExtraction.js';
import { consumeTurnNotes } from './systemNotes.js';

export interface CloseRunExtractionOptions {
  config: ExtractionConfig;
  turnMessageBaseline: number;
  run: () => Promise<boolean>;
  trackBackground: (promise: Promise<void>) => void;
  /** The store without this turn's lease: extraction may finish after the lease is released. */
  runStore?: RunStore;
  betweenTurns?: (write: () => Promise<void>) => Promise<void>;
}

export interface CloseRunOptions {
  session: Session;
  /** Number of inline audit entries present when this turn opened. */
  auditBaseline?: number;
  runState: RunState;
  runStore: RunStore;
  sessionStore: SessionStore;
  hooks?: Hooks;
  ctx: RunContext;
  ended?: boolean;
  /** The turn produced its reply. False when it threw or was cancelled. */
  completed?: boolean;
  endReason?: string;
  extraction?: CloseRunExtractionOptions;
}

export async function closeRun(options: CloseRunOptions): Promise<void> {
  const { session, runState, runStore, sessionStore, hooks, ctx } = options;

  consumeTurnNotes(runState);
  if (options.completed && !runState.waitingFor) delete runState.wake;
  runState.updatedAt = Date.now();
  if (options.ended) {
    runState.status = 'finished';
  } else if (runState.status === 'running') {
    runState.status = 'idle';
  }
  clearRunLease(runState);
  await runStore.putRunState(runState);

  if (options.extraction) {
    await runExtractionAtClose({
      runState,
      runStore,
      ...options.extraction,
    });
  }

  if (options.ended) {
    await runHookSafely('onConversationEnd', () =>
      hooks?.onConversationEnd?.({ session, reason: options.endReason }),
    );
  }

  await mutateSessionWithRetry(sessionStore, session.id, (latest) => {
    latest.workingMemory = structuredClone(ctx.session.workingMemory);
    latest.currentAgent = runState.activeAgentId;
    latest.activeAgentId = runState.activeAgentId;
    latest.messages = [...runState.messages];
    latest.handoffHistory = session.handoffHistory;
    if (session.metadata?.audit) {
      latest.metadata ??= {
        createdAt: latest.createdAt,
        lastActiveAt: latest.updatedAt,
        totalTokens: 0,
        totalSteps: 0,
        handoffHistory: [],
      };
      latest.metadata.audit = [...session.metadata.audit];
    }
  });

  if (sessionStore.appendAuditEntry) {
    const createdThisTurn = session.metadata?.audit?.slice(options.auditBaseline ?? 0) ?? [];
    for (const entry of createdThisTurn) {
      await sessionStore.appendAuditEntry(session.id, entry);
    }
  }
}
