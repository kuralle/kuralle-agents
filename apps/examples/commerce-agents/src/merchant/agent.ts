// The merchant agent as a Kuralle `defineAgent`, built once per deployment.

import { defineAgent, type AgentConfig, type SkillLike } from '@kuralle-agents/core';
import type { LanguageModel } from 'ai';
import { MemoryRuntime, type MemoryStore } from '../common/memory.js';
import type { ToolOutcome } from '../common/outcome.js';
import { loadSkillsDir } from '../common/skills.js';
import type { MerchantBackend } from './backend.js';
import type { MerchantAgentConfig } from './config.js';
import { MERCHANT_FENCE } from './fencing.js';
import { MERCHANT_GROUNDING_RULES } from './grounding.js';
import { MERCHANT_MEMORY_EXTRACTION_PROMPT } from './memory.js';
import type { MerchantComponent } from './presentation.js';
import { buildMerchantStaticSystem } from './prompt.js';
import { buildMerchantTools, MerchantHandlers, type MerchantIdentity } from './tools.js';

export interface MerchantAgentOptions {
  id?: string;
  config: MerchantAgentConfig;
  backend: MerchantBackend;
  identity: MerchantIdentity;
  model: LanguageModel;
  memoryModel?: LanguageModel;
  /** The analysis delegate's model; the main model when omitted. */
  analysisModel?: LanguageModel;
  memoryStore?: MemoryStore | null;
  skillsDir?: string;
  skills?: SkillLike[];
  extensions?: readonly MerchantComponent[];
  domainError?: (error: unknown) => ToolOutcome | null;
  timezone?: string;
}

export interface MerchantAgentBundle {
  agent: AgentConfig;
  config: MerchantAgentConfig;
  backend: MerchantBackend;
  identity: MerchantIdentity;
  memory: MemoryRuntime;
  handlers: MerchantHandlers;
  skills: SkillLike[];
  staticSystem: string;
  grounding: typeof MERCHANT_GROUNDING_RULES;
}

export function buildMerchantAgent(options: MerchantAgentOptions): MerchantAgentBundle {
  const skills = options.skills ?? (options.skillsDir ? loadSkillsDir(options.skillsDir) : []);
  const memory = new MemoryRuntime({
    config: options.config,
    store: options.memoryStore ?? null,
    fence: MERCHANT_FENCE,
    extractionPrompt: MERCHANT_MEMORY_EXTRACTION_PROMPT,
    model: options.memoryModel ?? options.model,
  });
  const handlers = new MerchantHandlers({
    backend: options.backend,
    config: options.config,
    memory,
    identity: options.identity,
    analysisModel: options.analysisModel ?? options.model,
    extensions: options.extensions,
    domainError: options.domainError,
    timezone: options.timezone,
  });
  const staticSystem = buildMerchantStaticSystem(options.config);
  const agent = defineAgent({
    id: options.id ?? 'merchant-agent',
    name: `${options.config.brandName} merchant agent`,
    description: 'Explains performance, maintains listings, acts on inventory and order alerts, prices and promotes, and drafts campaigns; every write is a staged change the host approves.',
    model: options.model,
    instructions: staticSystem,
    tools: buildMerchantTools(handlers),
    skills,
    limits: {
      maxSteps: options.config.maxToolIterations + 2,
      toolMaxSteps: options.config.maxToolIterations,
      maxToolConcurrency: 8,
    },
  });
  return {
    agent,
    config: options.config,
    backend: options.backend,
    identity: options.identity,
    memory,
    handlers,
    skills,
    staticSystem,
    grounding: MERCHANT_GROUNDING_RULES,
  };
}
