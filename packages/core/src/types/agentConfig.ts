import type { LanguageModel } from 'ai';
import type { ProcedureDefinition } from '../harness/procedure.js';
import type { Route, RoutingPolicy } from './route.js';
import type { Guardrails, Limits } from './guardrails.js';
import type { AgentKnowledge, AgentMemory } from './grounding.js';
import { validateExtractorList } from '../memory/extract/defineExtractor.js';
import type { RefinementCapability } from '../capabilities/RefinementCapability.js';
import type { ValidationCapability } from '../capabilities/ValidationCapability.js';
import type { Policy } from '../runtime/policies/toolPolicy.js';
import type { AnyTool } from './effectTool.js';
import type { FileSystem } from './filesystem.js';
import type { Shell } from './shell.js';
import type { SkillSource } from './skills.js';
import type { Session } from './session.js';

export type AgentWorkspaceDefinition =
  | FileSystem
  | {
      fs: FileSystem;
      shell?: Shell;
      readOnly?: boolean;
      /** Expose workspace mutation operations to the model. Defaults false even when executor code may write. */
      modelWritable?: boolean;
      /** Model-facing path and mount guidance appended to the workspace tool description. */
      instructions?: string;
    };

export interface AgentWorkspaceResolverContext {
  session: Session;
  agentId: string;
}

export type AgentWorkspaceResolver = (
  context: AgentWorkspaceResolverContext,
) => AgentWorkspaceDefinition | Promise<AgentWorkspaceDefinition>;

export type AgentWorkspaceConfig = AgentWorkspaceDefinition | AgentWorkspaceResolver;

export type Instructions =
  | string
  | ((ctx: { state: Record<string, unknown> }) => string | Promise<string>);

export interface AgentConfig {
  id: string;
  name?: string;
  description?: string;
  instructions?: Instructions;
  model?: LanguageModel;
  /** Optional model for control-path tasks (routing, memory extraction, compaction). Defaults to `model`. */
  controlModel?: LanguageModel;
  /** Durable, model-callable effect tools. */
  tools?: Record<string, AnyTool>;
  /** Safe, always-available domain tools exposed on every turn. */
  globalTools?: Record<string, AnyTool>;
  /**
   * Guarded Procedures: Zod state schema + deterministic tool-boundary preconditions
   * + concise SOP instructions. Projected into the volatile tail of ONE prompt-cached loop.
   */
  procedures?: ProcedureDefinition[];
  routes?: Route[];
  routing?: RoutingPolicy;
  agents?: AgentConfig[];
  handoffs?: string[];
  knowledge?: AgentKnowledge;
  memory?: AgentMemory;
  guardrails?: Guardrails;
  limits?: Limits;
  /** Post-turn validation policies (grounding/confidence gate). Default: none. */
  validate?: ValidationCapability[];
  /** Pre-turn refinement policies. Default: none. */
  refine?: RefinementCapability[];
  /** Decides allow / ask / deny for every tool call this agent makes. */
  policy?: Policy;
  workspace?: AgentWorkspaceConfig;
  skills?: SkillSource;
}

export function defineAgent(config: AgentConfig): AgentConfig {
  if (config.memory?.extract) {
    validateExtractorList(config.memory.extract);
  }
  return config;
}
