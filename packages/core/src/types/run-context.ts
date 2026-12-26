import type { Policy } from '../runtime/policies/toolPolicy.js';
import type { LanguageModel, ModelMessage, TelemetryOptions } from 'ai';
import type { Session } from './session.js';
import type { OutputProcessor } from './processors.js';
import type { RunState } from '../runtime/durable/types.js';
import type { RunStore } from '../runtime/durable/RunStore.js';
import type { StreamPart } from './stream.js';
import type { ValidationCapability } from '../capabilities/ValidationCapability.js';
import type { Limits } from './guardrails.js';
import type { AnyTool } from './effectTool.js';
import type { FileSystem } from './filesystem.js';
import type { Instructions } from './agentConfig.js';
import type { AgentKnowledgeOverrides, SourceRef, RetrievalCacheAdapter } from './knowledge.js';
import type { StandardSchemaV1 } from './standard-schema.js';
import type { SkillHandle } from '../skills/skillHandle.js';
import type { SkillActivation } from '../skills/skillActivation.js';
import type { LiveSkillCatalog } from '../skills/liveSkillCatalog.js';
import type { SkillLike } from './skills.js';
import type { ProcedureDefinition } from '../harness/procedure.js';
import type { WakeOptions } from '../scheduler/index.js';

export interface ResumedToolOutcome {
  requestId: string;
  toolName: string;
  args: unknown;
  toolCallId: string;
  result: unknown;
  failed: boolean;
}

export interface GatherScope {
  query?: string;
  knowledge?: AgentKnowledgeOverrides & { autoRetrieve?: boolean };
  memory?: { preload?: boolean; tokenBudget?: number };
}

export interface EffectToolExecutor {
  execute(args: {
    name: string;
    args: unknown;
    session: Session;
    toolCallId?: string;
    abortSignal?: AbortSignal;
    toolCtx?: ToolContext;
    def?: AnyTool;
  }): Promise<unknown>;
  getTool?(name: string): AnyTool | undefined;
}

export interface AutoRetrieveResult {
  block?: string;
  citations?: SourceRef[];
}

export interface AutoRetrieveProvider {
  retrieve(ctx: RunContext, scope?: GatherScope): Promise<AutoRetrieveResult | string | undefined>;
}

export interface MemoryService {
  preload?(ctx: RunContext, scope?: GatherScope): Promise<string | undefined>;
}

export interface RunContext {
  hostClassify?: typeof import('../runtime/select.js').classifyHostTarget;
  session: Session;
  runState: RunState;
  runStore: RunStore;
  emit: (part: StreamPart) => void;
  toolExecutor: EffectToolExecutor;
  policy: Policy;
  model: LanguageModel;
  controlModel: LanguageModel;
  validationPolicies: ValidationCapability[];
  outputProcessors: OutputProcessor[];
  limits?: Limits;
  autoRetrieve?: AutoRetrieveProvider;
  memoryService?: MemoryService;
  bargeIn?: AbortSignal;
  abortSignal?: AbortSignal;
  telemetry?: TelemetryOptions;
  /** Set when a wake, not a user message, started this turn. */
  readonly wake?: WakeOptions;
  lastRetrievalCitations?: SourceRef[];
  retrievalCache?: RetrievalCacheAdapter;
  baseInstructions?: Instructions;
  globalTools?: Record<string, AnyTool>;
  agentTools?: Record<string, AnyTool>;
  /** Active agent's Guarded Procedures (used for stable catalog + volatile tail projection). */
  procedures?: ProcedureDefinition[];
  /** Stable compiled tool surface for the active agent's procedures. */
  procedureTools?: Record<string, AnyTool>;
  /** Level-1 procedure catalog placed in the byte-stable system head. */
  procedureCatalog?: string;
  skillPrompt?: string;
  workingMemoryPrompt?: string;
  workingMemoryTools?: Record<string, AnyTool>;
  fs?: FileSystem;
  getSkill(name: string): SkillHandle;
  skillActivations?: SkillActivation[];
  skillMetaByName?: ReadonlyMap<string, import('../types/skills.js').SkillMeta>;
  skillCatalog?: LiveSkillCatalog;
  addSkill(skill: SkillLike): Promise<void>;
  removeSkill(name: string): Promise<void>;
  tool(
    name: string,
    args: unknown,
    options?: {
      toolCallId?: string;
      def?: AnyTool;
      toolCtx?: ToolContext;
      callsite?: string;
      index?: number;
    },
  ): Promise<unknown>;
  approve(req: { title: string; description?: string }): Promise<{ approved: boolean; by?: string }>;
  signal<T>(
    name: string,
    opts: {
      schema: StandardSchemaV1<unknown, T>;
      responseSchema?: Record<string, unknown>;
      title?: string;
      description?: string;
      deadline?: number;
      meta?: Record<string, unknown>;
    },
  ): Promise<T>;
  now(): Promise<number>;
  uuid(): Promise<string>;
  reserveCallsites(count: number): string[];
  attachInterruptContinuation(messages: ModelMessage[]): Promise<void>;
  resumePendingInterrupt(def?: AnyTool): Promise<ResumedToolOutcome | undefined>;
}

export type ActionContext = Pick<
  RunContext,
  'tool' | 'approve' | 'signal' | 'now' | 'uuid' | 'emit' | 'fs' | 'getSkill'
>;

export type ToolContext = Pick<
  RunContext,
  'session' | 'runState' | 'tool' | 'now' | 'uuid' | 'emit' | 'fs' | 'abortSignal' | 'getSkill' | 'wake'
> & { readonly effectKey?: string };

export type { ModelMessage };
