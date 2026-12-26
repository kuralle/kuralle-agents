import type { FinishReason, LanguageModelUsage, ModelMessage, TelemetryOptions } from 'ai';
import type { TurnIncompletePayload } from '../../types/stream.js';
import { isControlFlowSignal } from '../controlFlowSignal.js';
import { aiSdkStep } from './aiSdkStep.js';
import { createTextBlockJoiner } from './textBlocks.js';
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

/** Kuralle owns continuation, effects and approval checkpoints. Providers supply one step. */
export class ConversationLoop implements ModelTurnLoop {
  constructor(private readonly infer: ModelStep = aiSdkStep) {}

  async run(input: ModelTurnLoopInput, state: ModelTurnLoopState, emit: (delta: string) => void): Promise<void> {
    const { ctx, model, purpose, maxSteps, system, volatileSystemBlocks, temperature } = input;
    const { abortSignal } = ctx;
    const messages = [...input.messages];
    const budget = ctx.limits?.maxToolCalls ?? Infinity;
    const localTools = { ...ctx.globalTools, ...ctx.workingMemoryTools, ...ctx.procedureTools, ...input.node.localTools };

    const text = createTextBlockJoiner(emit);

    // Only a speaking turn that used up its planning steps gets a final tool-free answer.
    for (let step = 0; step <= maxSteps; step++) {
      const finalAnswer = step === maxSteps;
      if (finalAnswer && purpose === 'extraction') return;
      abortSignal?.throwIfAborted();
      const tools = finalAnswer ? undefined : input.tools;
      const callId = globalThis.crypto.randomUUID();
      ctx.emit({ channel: 'internal', type: 'model-call-start', payload: { callId, modelId: languageModelId(model), step } });
      text.startBlock();
      let hadText = false;
      let result: StepResult | undefined;
      try {
        result = await this.infer({
          purpose, model, system, volatileSystemBlocks, temperature, messages, tools,
          sessionId: ctx.session.id, abortSignal, telemetry: ctx.telemetry,
        }, delta => {
          if (abortSignal?.aborted || !delta) return;
          hadText = true;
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
        ctx.emit({ channel: 'internal', type: 'turn-incomplete', payload: { ...state.incomplete, hadText } });
        return;
      }
      for (const call of result.calls) {
        if (!tools || !Object.hasOwn(tools, call.toolName)) {
          throw new Error(`Tool "${call.toolName}" is unavailable in this step`);
        }
      }
      const start = state.toolMessages.length;
      state.toolMessages.push(...result.messages);
      try {
        await dispatchModelToolCalls(ctx, result.calls, localTools, ({ call, outcome }) => {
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
}
