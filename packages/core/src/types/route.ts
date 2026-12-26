import type { LanguageModel } from 'ai';
import type { HandoffInputFilter } from '../runtime/handoffFilters.js';

export interface Route {
  agent?: string;
  when: string;
  filter?: HandoffInputFilter;
}

export interface RoutingPolicy {
  /** Model for pure-dispatcher routing when an agent has no local answering surface. */
  model?: LanguageModel;
  /** Buffer text until control resolves (compliance text). Default: relaxed cancel-on-late-control. */
  dispatch?: 'strict';
  /**
   * Whether an answering agent with transfer targets gets the built-in `transfer_to_agent` tool.
   * Default `true`. With `false`, the agent hands off only through your own tools that return
   * `{ __handoff: true, targetAgentId }`: the classifier that normally handles a silent turn does
   * not transfer either. The targets must still be listed in `handoffs`, `agents`, or `routes`.
   */
  transferTool?: boolean;
}

export type { HandoffInputFilter } from '../runtime/handoffFilters.js';
