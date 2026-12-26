import { z } from 'zod';
import type { AgentConfig } from '../types/agentConfig.js';
import type { AnyTool } from '../types/effectTool.js';
import { defineTool } from '../tools/effect/defineTool.js';

export interface TransferTarget {
  id: string;
  descriptions: string[];
}

export function collectTransferTargets(agent: AgentConfig): TransferTarget[] {
  const byId = new Map<string, TransferTarget>();

  for (const route of agent.routes ?? []) {
    if (!route.agent) continue;
    const desc = `When: ${route.when}`;
    const existing = byId.get(route.agent);
    if (existing) existing.descriptions.push(desc);
    else byId.set(route.agent, { id: route.agent, descriptions: [desc] });
  }

  for (const child of agent.agents ?? []) {
    const desc = child.description ?? child.name ?? child.id;
    const existing = byId.get(child.id);
    if (existing) {
      if (!existing.descriptions.includes(desc)) existing.descriptions.push(desc);
    } else {
      byId.set(child.id, { id: child.id, descriptions: [desc] });
    }
  }

  for (const handoffId of agent.handoffs ?? []) {
    const child = agent.agents?.find((a) => a.id === handoffId);
    const desc = child?.description ?? child?.name ?? handoffId;
    const existing = byId.get(handoffId);
    if (existing) {
      if (!existing.descriptions.includes(desc)) existing.descriptions.push(desc);
    } else {
      byId.set(handoffId, { id: handoffId, descriptions: [desc] });
    }
  }

  return [...byId.values()];
}

function createTransferToAgentTool(targets: TransferTarget[]): AnyTool {
  const ids = targets.map((t) => t.id) as [string, ...string[]];
  const lines = targets.map((t) => `- ${t.id}: ${t.descriptions.join('; ')}`).join('\n');
  return defineTool({
    name: 'transfer_to_agent',
    description:
      'Transfer the conversation to a specialized agent when the user needs a specialist. ' +
      'Call this INSTEAD of answering in prose or saying a filler/acknowledgement like "Sure" or "One moment"; ' +
      'do not announce a transfer between agents to the user. ' +
      'When the target is a human, put what the user should read in `userMessage`.\n\n' +
      `Available targets:\n${lines}`,
    input: z.object({
      targetAgentId: z.enum(ids).describe('Target agent id'),
      reason: z.string().describe('Why this transfer — include relevant context'),
      summary: z.string().optional().describe('Optional summary of progress so far'),
      userMessage: z
        .string()
        .optional()
        .describe(
          'Optional brief message for the user in their exact language and script when handing off ' +
            'to a human (omit for silent transfers between internal agents).',
        ),
    }),
    execute: async ({ targetAgentId, reason, summary, userMessage }) => ({
      __handoff: true,
      targetAgentId,
      targetAgent: targetAgentId,
      reason,
      summary,
      userMessage,
    }),
  });
}

export function buildHostControlTools(agent: AgentConfig): Record<string, AnyTool> {
  if (agent.routing?.transferTool === false) return {};
  // Node tools win over global tools when they are merged, so the built-in one must step aside here.
  if (agent.globalTools?.transfer_to_agent) return {};
  const targets = collectTransferTargets(agent);
  if (targets.length === 0) return {};
  return { transfer_to_agent: createTransferToAgentTool(targets) };
}

export function hasHostControlTargets(agent: AgentConfig): boolean {
  return collectTransferTargets(agent).length > 0;
}
