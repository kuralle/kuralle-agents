// The shopping agent as a Kuralle `defineAgent`: the static prompt, the tool list, the skills
// catalog, and the memory runtime, built once per deployment.

import { defineAgent, type AgentConfig, type SkillLike } from '@kuralle-agents/core';
import type { LanguageModel } from 'ai';
import { MemoryRuntime, type MemoryStore } from '../common/memory.js';
import type { ToolOutcome } from '../common/outcome.js';
import { loadSkillsDir } from '../common/skills.js';
import type { StorefrontBackend } from './backend.js';
import type { ShoppingAgentConfig } from './config.js';
import { STOREFRONT_FENCE } from './fencing.js';
import { SHOPPING_GROUNDING_RULES } from './grounding.js';
import { SHOPPING_MEMORY_EXTRACTION_PROMPT } from './memory.js';
import type { ShoppingComponent } from './presentation.js';
import { buildShoppingStaticSystem } from './prompt.js';
import { buildShoppingTools, ShoppingHandlers } from './tools.js';

export interface ShoppingAgentOptions {
  id?: string;
  config: ShoppingAgentConfig;
  backend: StorefrontBackend;
  model: LanguageModel;
  /** The post-turn extraction model; the main model when omitted. */
  memoryModel?: LanguageModel;
  memoryStore?: MemoryStore | null;
  skillsDir?: string;
  skills?: SkillLike[];
  extensions?: readonly ShoppingComponent[];
  domainError?: (error: unknown) => ToolOutcome | null;
  timezone?: string;
}

export interface ShoppingAgentBundle {
  agent: AgentConfig;
  config: ShoppingAgentConfig;
  backend: StorefrontBackend;
  memory: MemoryRuntime;
  handlers: ShoppingHandlers;
  skills: SkillLike[];
  staticSystem: string;
  grounding: typeof SHOPPING_GROUNDING_RULES;
}

export function buildShoppingAgent(options: ShoppingAgentOptions): ShoppingAgentBundle {
  const skills = options.skills ?? (options.skillsDir ? loadSkillsDir(options.skillsDir) : []);
  const memory = new MemoryRuntime({
    config: options.config,
    store: options.memoryStore ?? null,
    fence: STOREFRONT_FENCE,
    extractionPrompt: SHOPPING_MEMORY_EXTRACTION_PROMPT,
    model: options.memoryModel ?? options.model,
  });
  const handlers = new ShoppingHandlers({
    backend: options.backend,
    config: options.config,
    memory,
    extensions: options.extensions,
    domainError: options.domainError,
    timezone: options.timezone,
  });
  const staticSystem = buildShoppingStaticSystem(options.config);
  const agent = defineAgent({
    id: options.id ?? 'shopping-agent',
    name: `${options.config.brandName} shopping agent`,
    description: 'Searches, compares, plans, fills the cart, answers order and policy questions, and remembers what a customer tells it.',
    model: options.model,
    instructions: staticSystem,
    tools: buildShoppingTools(handlers),
    skills,
    limits: {
      maxSteps: options.config.maxToolIterations + 2,
      toolMaxSteps: options.config.maxToolIterations,
      maxToolConcurrency: 8,
    },
  });
  return { agent, config: options.config, backend: options.backend, memory, handlers, skills, staticSystem, grounding: SHOPPING_GROUNDING_RULES };
}
