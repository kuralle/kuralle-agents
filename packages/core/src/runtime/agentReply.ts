import type { AgentConfig } from '../types/agentConfig.js';
import type { AgentTurnNode, ResolvedNode } from '../types/channel.js';
import type { AnyTool } from '../types/effectTool.js';
import { buildToolSet } from '../tools/effect/defineTool.js';
import { deriveAgentShape } from './deriveAgent.js';
import { buildHostControlTools } from './hostControlTools.js';
import { renderInstructions } from './systemPrompt.js';

export async function prepareAgentTurnNode(
  agent: AgentConfig,
  state: Record<string, unknown>,
  procedureTools: Record<string, AnyTool> = {},
): Promise<ResolvedNode> {
  const shape = deriveAgentShape(agent);
  const localTools: Record<string, AnyTool> = {
    ...(shape.isAnsweringAgent ? buildHostControlTools(agent) : {}),
    ...agent.tools,
    ...procedureTools,
  };

  const label = agent.name ?? agent.id;
  const instructions =
    agent.instructions ??
    (shape.isAnsweringAgent
      ? `You are ${label}. Help the user concisely in their own language. Do not mention internal routing.`
      : '');

  const prompt = await renderInstructions(instructions, state);
  const tools = Object.keys(localTools).length > 0 ? buildToolSet(localTools) : {};

  const node: AgentTurnNode = {
    id: `${agent.id}__turn`,
    instructions,
    tools: Object.keys(tools).length > 0 ? tools : undefined,
    model: agent.model,
  };

  return { node, prompt, tools, localTools };
}
