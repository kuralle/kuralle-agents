import type { AgentConfig } from '../../types/agentConfig.js';
import type { ValidationCapability } from '../../capabilities/ValidationCapability.js';
import type { OutputProcessor } from '../../types/processors.js';
import type { Limits } from '../../types/guardrails.js';
import { createToolEnforcer, type ToolEnforcer } from '../../guards/ToolEnforcer.js';

export interface ResolvedAgentPolicies {
  outputProcessors: OutputProcessor[];
  validationPolicies: ValidationCapability[];
  limits?: Limits;
  enforcer?: ToolEnforcer;
}

export function resolveAgentPolicies(agent: AgentConfig): ResolvedAgentPolicies {
  const guardrails = agent.guardrails;
  const enforcementRules = guardrails?.enforcement ?? [];

  return {
    outputProcessors: guardrails?.output ?? [],
    validationPolicies: agent.validate ?? [],
    limits: agent.limits,
    enforcer: enforcementRules.length > 0 ? createToolEnforcer(enforcementRules) : undefined,
  };
}
