import type { InputProcessor, OutputProcessor } from './processors.js';
import type { EnforcementRule, ToolPolicy } from './tool.js';

export interface Guardrails {
  input?: InputProcessor[];
  output?: OutputProcessor[];
  tools?: Record<string, ToolPolicy>;
  enforcement?: EnforcementRule[];
}

export interface Limits {
  maxTurns?: number;
  maxSteps?: number;
  toolMaxSteps?: number;
  /** Per model loop. A batch exceeding the remaining budget is rejected before dispatch. */
  maxToolCalls?: number;
  maxOscillations?: number;
  /**
   * Ceiling on parallel-safe tools executing at once within one model-emitted batch.
   * Defaults to `DEFAULT_MAX_TOOL_CONCURRENCY` (8). Raise it deliberately; the
   * model's batch size must never be the concurrency policy, and above eight the
   * session store's CAS starts rejecting concurrent writes.
   */
  maxToolConcurrency?: number;
  /** Token ceiling on a single tool result as the MODEL sees it. Default 8000.
   *  The journal and `ctx.tool()` always keep the full value. */
  maxToolResultTokens?: number;
}
