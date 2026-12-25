import type { ToolSet } from 'ai';
import type { ResolvedNode } from '../../types/channel.js';
import type { AnyTool } from '../../types/effectTool.js';
import type { RunContext } from '../../types/run-context.js';
import { buildToolSet } from '../../tools/effect/index.js';

export type ResolveNodeToolsContext = Pick<
  RunContext,
  'globalTools' | 'workingMemoryTools' | 'procedureTools'
>;

/**
 * Compose one stable, sorted, model-visible tool surface for the turn.
 * Tools are NEVER dropped mid-conversation so Anthropic/OpenAI prefix caches stay hot.
 */
export function resolveNodeTools(
  resolved: ResolvedNode,
  ctx: ResolveNodeToolsContext,
  agentToolDefs: Record<string, AnyTool> = {},
): ToolSet | undefined {
  const merged: Record<string, AnyTool> = {
    ...agentToolDefs,
    ...(ctx.globalTools ?? {}),
    ...(ctx.workingMemoryTools ?? {}),
    ...(ctx.procedureTools ?? {}),
    ...(resolved.localTools ?? {}),
  };

  const aiTools: ToolSet = { ...resolved.tools };
  for (const [name, tool] of Object.entries(merged)) {
    if (tool && !aiTools[name]) {
      Object.assign(aiTools, buildToolSet({ [name]: tool }));
    }
  }

  const keys = Object.keys(aiTools).sort();
  if (keys.length === 0) return undefined;
  return Object.fromEntries(keys.map((k) => [k, aiTools[k]!])) as ToolSet;
}
