// The shopping agent's grounding rules, in precedence order: a store-terms question starts
// from search_policies (no prefetch form: the query is the model's to write), a post-purchase
// question from get_orders, and a mention of an unseen product id from get_product_details.

import { findToken, matchesTermsAndCues, type GroundingRule } from '../common/grounding.js';
import type { ShoppingAgentConfig } from './config.js';
import type { ShoppingSessionState } from './types.js';

export type ShoppingGroundingRule = GroundingRule<ShoppingAgentConfig, ShoppingSessionState>;

export const SHOPPING_GROUNDING_RULES: readonly ShoppingGroundingRule[] = [
  {
    name: 'policy',
    tool: 'search_policies',
    fires: (config, text) =>
      config.enablePolicies &&
      config.policyGroundingGate &&
      matchesTermsAndCues(text, config.policyIntentTerms, config.policyIntentCues)
        ? {}
        : null,
  },
  {
    name: 'orders',
    tool: 'get_orders',
    fires: (config, text) =>
      config.enableOrders &&
      config.orderGroundingGate &&
      matchesTermsAndCues(text, config.orderIntentTerms, config.orderIntentCues)
        ? {}
        : null,
    prefetchIntro: () => 'Recent orders for this turn, fetched by the host (the same data a get_orders call returns):',
  },
  {
    name: 'catalog',
    tool: 'get_product_details',
    fires: (config, text, state) => {
      if (!config.catalogGroundingGate) return null;
      const token = findToken(text, config.productIdPatterns);
      if (!token) return null;
      const seen = new Set(Object.keys(state.seen_products).map((id) => id.toUpperCase()));
      return seen.has(token.toUpperCase()) ? null : { product_id: token };
    },
    prefetchIntro: (args) =>
      `Catalog record for ${String(args.product_id)}, fetched by the host (the same data a get_product_details call returns):`,
  },
];
