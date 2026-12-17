import { composeSystem, renderInstructions } from '../../flow/nodeBuilders.js';
import { currentFlowState } from '../../flow/flowState.js';
import type { RunContext } from '../../types/run-context.js';
import type { DecideNode, ReplyNode } from '../../types/flow.js';

export async function renderTurnSystem(node: ReplyNode | DecideNode, ctx: RunContext, prompt?: string) {
  const state = currentFlowState(ctx.runState);
  const text = prompt ?? await renderInstructions(node.instructions, state);
  // A free conversation uses the agent persona as its reply node. Render and
  // send it only once, in the stable prefix shared with flow and decision calls.
  const shared = ctx.baseInstructions === node.instructions;
  const base = shared ? text : ctx.baseInstructions && await renderInstructions(ctx.baseInstructions, state);
  return composeSystem(base, shared ? '' : text, state, ctx.skillPrompt, ctx.workingMemoryPrompt);
}
