import { renderInstructions } from '../../flow/nodeBuilders.js';
import { defineAgent } from '../../authoring/defineAgent.js';
import type { AgentConfig, Instructions } from '../../types/agentConfig.js';
import { createFlowBuilderTools } from './tools.js';
import { FLOW_BUILDER_AUTHORING_PLAYBOOK } from './playbook.js';
import type { FlowBuilderHost } from './types.js';

export interface CreateFlowBuilderAgentOptions extends AgentConfig {
  /** Host-specific policy composed after the shared playbook. */
  surfaceInstructions: string;
  host: FlowBuilderHost;
}

export function composeFlowBuilderInstructions(
  surfaceInstructions: string,
  extra?: Instructions,
): Instructions {
  const head = `${FLOW_BUILDER_AUTHORING_PLAYBOOK}\n\n## Surface policy\n\n${surfaceInstructions}`;
  if (extra === undefined) return head;
  if (typeof extra === 'string') return `${head}\n\n${extra}`;
  return async (ctx) => {
    return `${head}\n\n${await renderInstructions(extra, ctx.state)}`;
  };
}

export function createFlowBuilderAgent(options: CreateFlowBuilderAgentOptions): AgentConfig {
  const { surfaceInstructions, host, instructions, tools, ...config } = options;
  return defineAgent({
    ...config,
    instructions: composeFlowBuilderInstructions(surfaceInstructions, instructions),
    tools: {
      ...tools,
      ...createFlowBuilderTools(host),
    },
  });
}
