import { composeSystem, renderInstructions } from '../systemPrompt.js';
import type { RunContext } from '../../types/run-context.js';
import type { AgentTurnNode } from '../../types/channel.js';

export async function renderTurnSystem(node: AgentTurnNode, ctx: RunContext, prompt?: string) {
  const state = ctx.runState.state;
  const text = prompt ?? (await renderInstructions(node.instructions, state));
  const shared = ctx.baseInstructions === node.instructions;
  const base = shared
    ? text
    : ctx.baseInstructions && (await renderInstructions(ctx.baseInstructions, state));
  return composeSystem(
    base,
    shared ? '' : text,
    state,
    ctx.skillPrompt,
    ctx.workingMemoryPrompt,
    ctx.procedureCatalog,
  );
}
