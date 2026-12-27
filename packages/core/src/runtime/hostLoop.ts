import type { ModelMessage } from 'ai';
import type { EscalationReason } from '../escalation/types.js';
import type { AgentConfig } from '../types/agentConfig.js';
import type { ChannelDriver, TurnControl } from '../types/channel.js';
import type { RunContext } from '../types/run-context.js';
import type { ToolCallRecord } from '../types/session.js';
import type { RunState } from './durable/types.js';
import { SuspendError } from './durable/RunStore.js';
import { prepareAgentTurnNode } from './agentReply.js';
import { deriveAgentShape } from './deriveAgent.js';
import {
  assertWithinTurnLimit,
  incrementTurnCount,
  LimitsExceededError,
} from './policies/limits.js';
import {
  classifyHostTarget,
  type ClassifyHostOptions,
  type HostGuardVerdict,
} from './select.js';
import { buildHostControlTools, collectTransferTargets, hasHostControlTargets } from './hostControlTools.js';
import { resolveDispatchMode, isAdvisoryDispatch } from './dispatchMode.js';
import { recordTurnUsageInMemory } from './turnTokenUsage.js';
import { settleDecisions } from './durable/decisions.js';
import { stampProcedureSummariesShown } from '../harness/procedure.js';

export type HostLoopResult =
  | {
      kind: 'handoff';
      to: string;
      reason?: string;
      category?: EscalationReason;
      userMessage?: string;
      /** Text the user already read in this turn. It is the last message of the run. */
      spokenText?: string;
      toolCallsMade?: ToolCallRecord[];
      /** What the agent's tools did in this turn. Save it together with the switch. */
      toolMessages?: ModelMessage[];
    }
  | { kind: 'ended'; reason: string }
  | { kind: 'paused' }
  | { kind: 'turnComplete' };

export interface HostLoopOptions {
  agent: AgentConfig;
  run: RunState;
  driver: ChannelDriver;
  ctx: RunContext;
  classify?: (opts: ClassifyHostOptions) => Promise<HostGuardVerdict>;
}

/**
 * Single-loop Conversational Harness host runner.
 * Zero DAG flows, zero pre-classifiers on answering agents, zero regex/wordlist NLP.
 */
export async function hostLoop(options: HostLoopOptions): Promise<HostLoopResult> {
  const { agent, run, driver, ctx } = options;
  const classify = options.classify ?? ctx.hostClassify ?? classifyHostTarget;
  ctx.hostClassify = classify;

  try {
    const shape = deriveAgentShape(agent);

    if (shape.isPureDispatcher) {
      return await runPureDispatcher(agent, run, ctx, classify);
    }

    if (!shape.isAnsweringAgent) return { kind: 'turnComplete' };
    return await runAnsweringAgent(agent, run, driver, ctx, classify);
  } catch (error) {
    if (error instanceof SuspendError) {
      return { kind: 'paused' };
    }
    if (error instanceof LimitsExceededError) {
      ctx.emit({ channel: 'client', type: 'error', payload: { error: error.message } });
      return { kind: 'ended', reason: error.message };
    }
    throw error;
  }
}

async function runPureDispatcher(
  agent: AgentConfig,
  run: RunState,
  ctx: RunContext,
  classify: (opts: ClassifyHostOptions) => Promise<HostGuardVerdict>,
): Promise<HostLoopResult> {
  incrementTurnCount(run);
  assertWithinTurnLimit(run, ctx.limits);

  const model = agent.routing?.model ?? ctx.controlModel;
  const verdict = await classify({
    agent,
    run,
    model,
    allowKeep: false,
    emit: ctx.emit,
    abortSignal: ctx.abortSignal,
    runStore: ctx.runStore,
    telemetry: ctx.telemetry,
  });

  const control: TurnControl | undefined =
    verdict.action === 'transfer' && verdict.targetAgentId
      ? { type: 'handoff', target: verdict.targetAgentId, reason: verdict.reason }
      : undefined;
  return executeHostControl(ctx, control);
}

async function runAnsweringAgent(
  agent: AgentConfig,
  run: RunState,
  driver: ChannelDriver,
  ctx: RunContext,
  classify: (opts: ClassifyHostOptions) => Promise<HostGuardVerdict>,
): Promise<HostLoopResult> {
  incrementTurnCount(run);
  assertWithinTurnLimit(run, ctx.limits);

  const capability = driver.outputCapability ?? 'kuralle-controlled-text';
  const dispatchMode = resolveDispatchMode(agent, capability);
  const advisoryDispatch = isAdvisoryDispatch(capability);
  const needsGuard = hasHostControlTargets(agent);

  const resolved = await prepareAgentTurnNode(agent, run.state, ctx.procedureTools);
  if (needsGuard) {
    resolved.hostControl = { dispatchMode, advisoryDispatch };
  }

  const turn = await driver.runAgentTurn(resolved, ctx);
  recordTurnUsageInMemory(ctx.runState, turn);

  if (turn.control) {
    if (turn.control.type === 'handoff' && !isValidTransfer(agent, turn.control.target)) {
      const error = unlistedTargetError(agent, turn.control.target);
      ctx.emit({ channel: 'client', type: 'error', payload: { error: error.message } });
      throw error;
    }
    // A transfer discards the text beside it. Every other control comes with text the driver sent.
    const spokenText =
      turn.control.type !== 'handoff' && turn.text.trim() ? turn.text : undefined;
    if (turn.control.type === 'handoff') {
      // The runtime saves these and settles the turn together with the switch to the next agent.
      const toolMessages = transferredToolMessages(agent, turn.toolMessages ?? []);
      return executeHostControl(ctx, turn.control, turn.toolCallsMade, undefined, toolMessages);
    }
    run.messages = [
      ...run.messages,
      ...(turn.toolMessages ?? []),
      ...(spokenText ? [{ role: 'assistant' as const, content: spokenText }] : []),
    ];
    settleDecisions(run);
    return executeHostControl(ctx, turn.control, turn.toolCallsMade, spokenText);
  }

  if (turn.text.trim()) {
    if (turn.toolMessages?.length) {
      run.messages = [...run.messages, ...turn.toolMessages];
    }
    const message: ModelMessage = { role: 'assistant', content: turn.text };
    run.messages = [...run.messages, message];
    settleDecisions(run);
    // Turn-boundary confirmation latch: user has now seen active procedure state summaries.
    stampProcedureSummariesShown(run.state);
    return { kind: 'turnComplete' };
  }

  // Fallback only if model produced neither text nor control tool when transfer targets exist.
  if (needsGuard && agent.routing?.transferTool !== false) {
    const verdict = await classify({
      agent,
      run,
      model: agent.routing?.model ?? ctx.controlModel,
      allowKeep: true,
      emit: ctx.emit,
      abortSignal: ctx.abortSignal,
      runStore: ctx.runStore,
      telemetry: ctx.telemetry,
    });
    if (verdict.action === 'transfer' && verdict.targetAgentId && isValidTransfer(agent, verdict.targetAgentId)) {
      return executeHostControl(ctx, {
        type: 'handoff',
        target: verdict.targetAgentId,
        reason: verdict.reason,
      });
    }
  }

  return { kind: 'turnComplete' };
}

/**
 * What the next agent, or a person, must know about this turn: the calls and their results. The text
 * beside them is left out because the user never read it, and so is a step that only transferred.
 */
function transferredToolMessages(agent: AgentConfig, messages: ModelMessage[]): ModelMessage[] {
  const isTransfer = (toolName: string) => Object.hasOwn(buildHostControlTools(agent), toolName);
  const dropped = new Set<string>();
  return messages.flatMap((message): ModelMessage[] => {
    if (message.role === 'tool') {
      const content = message.content.filter(
        (part) => part.type !== 'tool-result' || !dropped.has(part.toolCallId),
      );
      return content.length > 0 ? [{ ...message, content }] : [];
    }
    if (message.role !== 'assistant' || typeof message.content === 'string') return [];
    const calls = message.content.filter((part) => part.type === 'tool-call');
    if (calls.every((call) => isTransfer(call.toolName))) {
      for (const call of calls) dropped.add(call.toolCallId);
      return [];
    }
    return [{ ...message, content: message.content.filter((part) => part.type !== 'text') }];
  });
}

function isValidTransfer(agent: AgentConfig, targetId: string): boolean {
  return collectTransferTargets(agent).some((t) => t.id === targetId);
}

function unlistedTargetError(agent: AgentConfig, targetId: string): Error {
  const listed = collectTransferTargets(agent).map((t) => `"${t.id}"`);
  return new Error(
    `Agent "${agent.id}" cannot hand off to "${targetId}": a tool returned that target, but the agent ` +
      `does not list it. Add "${targetId}" to its \`handoffs\` (or to \`agents\` or \`routes\`). ` +
      `Listed targets: ${listed.join(', ') || 'none'}.`,
  );
}

function executeHostControl(
  ctx: RunContext,
  control: TurnControl | undefined,
  toolCallsMade?: ToolCallRecord[],
  spokenText?: string,
  toolMessages?: ModelMessage[],
): HostLoopResult {
  if (!control) {
    ctx.emit({
      channel: 'client',
      type: 'error',
      payload: { error: 'No valid host control target resolved' },
    });
    return { kind: 'ended', reason: 'dispatch_failed' };
  }

  if (control.type === 'handoff') {
    ctx.emit({
      channel: 'internal',
      type: 'handoff',
      payload: { targetAgent: control.target, reason: control.reason },
    });
    return {
      kind: 'handoff',
      to: control.target,
      reason: control.reason,
      userMessage: control.userMessage,
      toolCallsMade,
      toolMessages,
    };
  }

  if (control.type === 'end') {
    return { kind: 'ended', reason: control.reason };
  }

  if (control.type === 'escalate') {
    return {
      kind: 'handoff',
      to: 'human',
      reason: control.reason,
      category: control.category,
      spokenText,
    };
  }

  if (control.type === 'recover') {
    return { kind: 'ended', reason: control.reason ?? 'error_degraded' };
  }

  return { kind: 'turnComplete' };
}
