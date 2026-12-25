import type {
  Tool as AiTool,
  ToolSet as AiToolSet,
  ToolExecutionOptions as AiToolExecutionOptions,
} from 'ai';

export type AiSdkTool<TInput = unknown, TResult = unknown> = AiTool<TInput, TResult>;
export type ToolSet = AiToolSet;

export interface ToolExecutionContext {
  session?: unknown;
  sessionId?: string;
  agentId?: string;
  step?: number;
  turn?: number;
  toolName?: string;
  toolCallId?: string;
  idempotencyKey?: string;
  runtime?: unknown;
  [key: string]: unknown;
}

export type ToolExecutionOptions = AiToolExecutionOptions<ToolExecutionContext>;
