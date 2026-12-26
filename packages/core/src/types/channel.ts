import type { LanguageModel, ModelMessage, ToolSet } from 'ai';
import type { UserInputContent } from '../runtime/userInput.js';
import type { RunContext } from './run-context.js';
import type { AnyTool } from './effectTool.js';
import type { DispatchMode } from '../runtime/dispatchMode.js';
import type { EscalationReason } from '../escalation/types.js';
import type { TurnIncompletePayload } from './stream.js';
import type { ToolCallRecord } from './session.js';
import type { Instructions } from './agentConfig.js';

export type DriverOutputCapability =
  | 'kuralle-controlled-text'
  | 'kuralle-controlled-tts'
  | 'native-realtime';

export interface HostControlContext {
  dispatchMode: DispatchMode;
  advisoryDispatch: boolean;
}

export interface AgentTurnNode {
  id: string;
  instructions: Instructions;
  tools?: ToolSet;
  model?: LanguageModel;
}

export interface ResolvedNode {
  node: AgentTurnNode;
  prompt: string;
  tools: ToolSet;
  localTools?: Record<string, AnyTool>;
  hostControl?: HostControlContext;
}

export interface ChannelDriver {
  readonly outputCapability?: DriverOutputCapability;
  runAgentTurn(node: ResolvedNode, ctx: RunContext): Promise<TurnResult>;
  awaitUser(ctx: RunContext): Promise<UserSignal>;
}

export interface TurnUsageSnapshot {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Input tokens on the final model call, i.e. current context-window occupancy. */
  contextTokens?: number;
}

export interface TurnResult {
  text: string;
  toolResults: ToolResultRecord[];
  /** The same calls as `toolResults`, with their outcome. Output guards read them as evidence. */
  toolCallsMade?: ToolCallRecord[];
  runId?: string;
  control?: TurnControl;
  interrupted?: boolean;
  confidence?: number;
  gateScope?: 'advisory';
  toolMessages?: ModelMessage[];
  usage?: TurnUsageSnapshot;
  incomplete?: { reason: TurnIncompletePayload['reason']; step: number };
}

export type UserSignal = { type: 'message'; input: UserInputContent };

export interface ToolResultRecord {
  name: string;
  args: unknown;
  result: unknown;
  toolCallId?: string;
}

export type TurnControl =
  | { type: 'handoff'; target: string; reason?: string; userMessage?: string }
  | { type: 'end'; reason: string }
  | { type: 'escalate'; reason: string; category?: EscalationReason }
  | { type: 'recover'; reason?: string };
