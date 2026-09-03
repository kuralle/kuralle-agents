// The merchant agent's grounding rules, in precedence order: a performance question starts
// from get_business_snapshot, and an apply request with nothing staged this session starts
// from get_pending_changes. `changeRequested` is the follow-through gate's detector.

import { matchesTermsAndCues, type GroundingRule } from '../common/grounding.js';
import { stagesChanges, type MerchantAgentConfig } from './config.js';
import type { MerchantSessionState } from './types.js';

export function changeRequested(config: MerchantAgentConfig, text: string): boolean {
  return (
    stagesChanges(config) &&
    config.stagingFollowthroughGate &&
    matchesTermsAndCues(text, config.changeIntentTerms, config.changeIntentCues, { numericLiterals: true })
  );
}

export type MerchantGroundingRule = GroundingRule<MerchantAgentConfig, MerchantSessionState>;

export const MERCHANT_GROUNDING_RULES: readonly MerchantGroundingRule[] = [
  {
    name: 'metrics',
    tool: 'get_business_snapshot',
    fires: (config, text) =>
      config.metricsGroundingGate && matchesTermsAndCues(text, config.metricsIntentTerms, config.metricsIntentCues) ? {} : null,
    prefetchIntro: () => 'Business snapshot for this turn, fetched by the host (the same data a get_business_snapshot call returns):',
  },
  {
    name: 'queue',
    tool: 'get_pending_changes',
    fires: (config, text, state) => {
      const lowered = text.toLowerCase();
      const fires =
        config.queueGroundingGate &&
        Object.keys(state.seen_changes).length === 0 &&
        changeRequested(config, text) &&
        config.applyIntentPhrases.some((phrase) => lowered.includes(phrase));
      return fires ? {} : null;
    },
    prefetchIntro: () => 'Pending approval queue for this turn, fetched by the host (the same data a get_pending_changes call returns):',
  },
];
