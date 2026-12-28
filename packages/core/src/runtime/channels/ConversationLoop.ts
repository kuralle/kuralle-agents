import type { FinishReason, LanguageModelUsage, ModelMessage, TelemetryOptions } from 'ai';
import type { TurnIncompletePayload } from '../../types/stream.js';
import { isControlFlowSignal } from '../controlFlowSignal.js';
import { aiSdkStep } from './aiSdkStep.js';
import type { AnyTool } from '../../types/effectTool.js';
import type { RunContext } from '../../types/run-context.js';
import { toolErrorResult } from '../../tools/controlResults.js';
import { createTextBlockJoiner, type TextBlockJoiner } from './textBlocks.js';
import type { ModelDecision } from '../durable/types.js';
import { dispatchModelToolCalls, toolResultMessage, type ModelToolCall } from './executeModelTool.js';
import type { ModelTurnLoop, ModelTurnLoopInput, ModelTurnLoopState } from './ModelTurnLoop.js';
import { addTurnUsage, languageModelId } from './turnUsage.js';

type Request = Pick<ModelTurnLoopInput,
  'model' | 'messages' | 'tools' | 'system' | 'volatileSystemBlocks' | 'temperature' | 'purpose'
> & { sessionId: string; abortSignal?: AbortSignal; telemetry?: TelemetryOptions };

export interface StepResult {
  finishReason: FinishReason;
  messages: ModelMessage[];
  calls: ModelToolCall[];
  usage?: LanguageModelUsage;
}

export type ModelStep = (request: Request, emit: (delta: string) => void) => Promise<StepResult>;

type Decision = 'done' | 'dispatch' | TurnIncompletePayload['reason'];

function decide(result: StepResult, finalAnswer: boolean, remaining: number): Decision {
  if (result.finishReason === 'stop') return 'done';
  if (result.finishReason !== 'tool-calls') return result.finishReason;
  if (finalAnswer || !result.calls.length) return 'error';
  if (!(result.calls.length <= remaining)) return 'tool-budget';
  return 'dispatch';
}

/** Answers a call from a batch that named a tool the model was not offered. None of the batch runs. */
function refuse(ctx: RunContext, { toolCallId, toolName, input }: ModelToolCall, offered: string[]) {
  const result = toolErrorResult(
    offered.includes(toolName)
      ? `Tool "${toolName}" was not run, because the same answer called a tool that is not available. Call it again if it is still needed.`
      : `Tool "${toolName}" is not available. Available tools: ${offered.join(', ') || 'none'}.`,
  );
  ctx.emit({ channel: 'internal', type: 'tool-call', payload: { toolName, args: input, toolCallId } });
  ctx.emit({ channel: 'internal', type: 'tool-result', payload: { toolName, result, toolCallId } });
  return toolResultMessage({ toolCallId, toolName, input }, result);
}

/** Kuralle owns continuation, effects and approval checkpoints. Providers supply one step. */
export class ConversationLoop implements ModelTurnLoop {
  constructor(private readonly infer: ModelStep = aiSdkStep) {}

  async run(input: ModelTurnLoopInput, state: ModelTurnLoopState, emit: (delta: string) => void): Promise<void> {
    const { ctx, purpose, maxSteps } = input;
    const { abortSignal } = ctx;
    const messages = [...input.messages];
    const budget = ctx.limits?.maxToolCalls ?? Infinity;
    const localTools = { ...ctx.globalTools, ...ctx.workingMemoryTools, ...ctx.procedureTools, ...input.node.localTools };

    const text = createTextBlockJoiner(emit);

    // Only a speaking turn that used up its planning steps gets a final tool-free answer.
    for (let step = 0; step <= maxSteps; step++) {
      if (step === maxSteps && purpose === 'extraction') return;
      abortSignal?.throwIfAborted();
      text.startBlock();
      const recorded = purpose === 'speaking' ? ctx.recordedDecision(step) : undefined;
      if (recorded) text.push(recorded.text);
      const decision = recorded ?? await this.ask(input, state, { step, messages, text, budget, localTools });
      if (!decision) return;
      const start = state.toolMessages.length;
      state.toolMessages.push(...decision.messages);
      try {
        await dispatchModelToolCalls(ctx, decision.calls, localTools, ({ call, outcome }) => {
          const { toolName, input: args, toolCallId } = call;
          const { result, control, failed } = outcome;
          state.toolResults.push({ name: toolName, args, result, toolCallId });
          state.toolCallsMade.push({ toolCallId, toolName, args, result, success: !failed, timestamp: Date.now() });
          state.control ??= control;
          state.toolMessages.push(toolResultMessage(call, result, ctx.limits?.maxToolResultTokens));
        });
      } catch (error) {
        if (isControlFlowSignal(error)) await ctx.attachInterruptContinuation(state.toolMessages);
        throw error;
      }
      if (state.control || await input.stopAfterToolResults?.(state)) return;
      messages.push(...state.toolMessages.slice(start));
    }
  }

  /** Asks the model once. Returns its tool calls, or `undefined` when the turn has no more to do. */
  private async ask(
    input: ModelTurnLoopInput,
    state: ModelTurnLoopState,
    at: {
      step: number;
      messages: ModelMessage[];
      text: TextBlockJoiner;
      budget: number;
      localTools: Record<string, AnyTool>;
    },
  ): Promise<Pick<ModelDecision, 'messages'> & { calls: ModelToolCall[] } | undefined> {
    const { ctx, model, purpose, system, volatileSystemBlocks, temperature } = input;
    const { step, messages, text, budget, localTools } = at;
    const { abortSignal } = ctx;
    const finalAnswer = step === input.maxSteps;
    const tools = finalAnswer ? undefined : input.tools;
    const callId = globalThis.crypto.randomUUID();
    ctx.emit({ channel: 'internal', type: 'model-call-start', payload: { callId, modelId: languageModelId(model), step } });
    let written = '';
    let result: StepResult | undefined;
    try {
      result = await this.infer({
        purpose, model, system, volatileSystemBlocks, temperature, messages, tools,
        sessionId: ctx.session.id, abortSignal, telemetry: ctx.telemetry,
      }, delta => {
        if (abortSignal?.aborted || !delta) return;
        written += delta;
        if (purpose === 'speaking') text.push(delta);
      });
    } catch (error) {
      if (!abortSignal?.aborted && !isControlFlowSignal(error)) {
        ctx.emit({ channel: 'client', type: 'error', payload: { error: error instanceof Error ? error.message : String(error) } });
      }
      throw error;
    } finally {
      const usage = result?.usage;
      if (usage) state.usage = addTurnUsage(state.usage, usage);
      ctx.emit({
        channel: 'internal', type: 'model-call-end',
        payload: {
          callId, finishReason: result?.finishReason ?? 'error',
          ...(usage?.inputTokens != null && { inputTokens: usage.inputTokens }),
          ...(usage?.outputTokens != null && { outputTokens: usage.outputTokens }),
          ...(usage?.inputTokenDetails?.cacheReadTokens != null && { cacheReadTokens: usage.inputTokenDetails.cacheReadTokens }),
          ...(usage?.inputTokenDetails?.cacheWriteTokens != null && { cacheWriteTokens: usage.inputTokenDetails.cacheWriteTokens }),
        },
      });
    }

    abortSignal?.throwIfAborted();
    const action = decide(result, finalAnswer, budget - state.toolCallsMade.length);
    if (action === 'done') return;
    if (action !== 'dispatch') {
      state.incomplete = { reason: action, step };
      ctx.emit({ channel: 'internal', type: 'turn-incomplete', payload: { ...state.incomplete, hadText: written !== '' } });
      return;
    }
    const offered = Object.keys(tools ?? {});
    let { messages: answer, calls } = result;
    if (!calls.every(({ toolName }) => offered.includes(toolName))) {
      answer = [...answer, ...calls.map((call) => refuse(ctx, call, offered))];
      calls = [];
    }
    if (purpose !== 'speaking') return { messages: answer, calls };
    return ctx.recordDecision(step, { messages: answer, calls, text: written }, localTools);
  }
}
