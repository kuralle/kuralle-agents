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
}

export type { HandoffInputFilter } from '../runtime/handoffFilters.js';
