import type { StandardSchemaV1 } from './standard-schema.js';
import type { ToolContext } from './run-context.js';

export interface ToolGuardContext {
  /** The same key that `execute` receives for this call. */
  effectKey: string;
  /** The state of the run. Changes to it are saved when the call goes on. */
  state: Record<string, unknown>;
  /** Whether the user's latest reply tells the agent to go ahead with this action. */
  userAgrees(action: {
    procedureId: string;
    actionName: string;
    actionDescription: string;
    state: Record<string, unknown>;
  }): Promise<boolean>;
}

export interface Tool<TInput = unknown, TOutput = unknown> {
  name: string;
  description: string;
  input?: StandardSchemaV1<TInput>;
  output?: StandardSchemaV1<TOutput>;
  needsApproval?: boolean;
  /**
   * Stop this tool when the user interrupts, and do not wait for it. For tools that only read.
   * By default a tool that started finishes, and the next turn knows its result.
   */
  interruptible?: boolean;
  interim?: string;
  interimAfterMs?: number;
  timeoutMs?: number;
  /** When false, a turn that continues runs this tool again instead of returning its saved result — for observation/mutation tools (fs, shell) whose result must be fresh. Default true. */
  replay?: boolean;
  /** Retry a pending journal entry only when the service deduplicates effectKey or the call is read-only. */
  retryPending?: boolean;
  /**
   * Safe to run concurrently with sibling calls in the same model-emitted batch. A function
   * form receives the RAW (unvalidated) model args — classification happens before schema
   * validation — and must not throw; a throw or a non-boolean return is treated as NOT
   * parallel-safe. Never model-controlled: the model cannot assert this, only the tool author.
   */
  parallelSafe?: boolean | ((args: TInput) => boolean);
  /** Override the auto-derived effect key (`idempotencyKey(logicalRunId, callsite, {name,args})`). Use when args are not a stable identity (e.g. a nonce). */
  idempotencyKey?: (args: TInput) => string;
  execute: (
    args: TInput,
    ctx?: ToolContext,
  ) => Promise<TOutput> | AsyncIterable<TOutput>;
  /**
   * Checked once per call, after the policy and before any approval. Return a value to refuse: it is
   * the result of the call, and `execute` does not run. Return `undefined` to let the call go on.
   * The actions of a procedure use it.
   */
  guard?: (args: unknown, ctx: ToolGuardContext) => Promise<unknown>;
  /** Recover from a thrown error by returning a result the model can act on. Not called for timeouts, aborts, schema violations, or control-flow signals. */
  onError?: (error: Error, args: TInput) => Promise<TOutput> | TOutput;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- reason: bivariant erased tool-collection storage; the AI-SDK/Mastra/VoltAgent pattern (per-tool inference stays at the defineTool authoring site)
export type AnyTool = Tool<any, any>;

export { defineTool } from '../tools/effect/defineTool.js';
