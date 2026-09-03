import { BASE_CONFIG_DEFAULTS, type BaseAgentConfig } from '../common/config.js';

export interface ShoppingAgentConfig extends BaseAgentConfig {
  /** One extra search rule for the domain (a travel deployment names its date filter). (prompt) */
  domainSearchNotes: string;
  /** Registers present_disclosure over StorefrontBackend.getDisclosure. (prompt) */
  enableDisclosures: boolean;

  // Systems the store has. Each switch, turned off, removes that system's tools, prompt lines,
  // and grounding rule. (prompt)
  enableCart: boolean;
  enableOrders: boolean;
  enablePolicies: boolean;
  enableFulfillment: boolean;

  // Cart caps, enforced by the gates.
  maxQuantityPerItem: number;
  maxCartLines: number;

  // Grounding gates. Deployments extend the lexicons with their domain's vocabulary.
  policyGroundingGate: boolean;
  policyIntentTerms: readonly string[];
  policyIntentCues: readonly string[];
  orderGroundingGate: boolean;
  orderIntentTerms: readonly string[];
  orderIntentCues: readonly string[];
  catalogGroundingGate: boolean;
  productIdPatterns: readonly string[];
}

export const SHOPPING_CONFIG_DEFAULTS: ShoppingAgentConfig = {
  ...BASE_CONFIG_DEFAULTS,
  assistantName: 'the shopping assistant',
  brandVoice: 'warm, concise, and plain about trade-offs',
  domainSearchNotes: '',
  enableDisclosures: false,
  enableCart: true,
  enableOrders: true,
  enablePolicies: true,
  enableFulfillment: true,
  maxQuantityPerItem: 24,
  maxCartLines: 100,
  policyGroundingGate: true,
  policyIntentTerms: [
    'return',
    'returns',
    'refund',
    'refunds',
    'exchange',
    'exchanges',
    'warranty',
    'guarantee',
    'cancel',
    'cancellation',
    'restocking',
    'fee',
    'fees',
    'shipping cost',
    'shipping costs',
    'delivery cost',
    'price match',
    'price lock',
    'membership',
    'subscription',
    'contract',
    'policy',
    'policies',
    'terms',
  ],
  policyIntentCues: ['?', 'how', 'what', 'when', 'can i', 'could i', 'do you', 'does', 'is there', 'tell me', 'explain', 'how long', 'how much'],
  orderGroundingGate: true,
  orderIntentTerms: ['order', 'orders', 'delivery', 'delivery address', 'package', 'parcel', 'shipment', 'tracking', 'tracking number'],
  orderIntentCues: ['?', 'where', 'when', 'status', 'cancel', 'change', 'return', 'refund', 'late', 'arrive', 'arrived', 'track', 'missing', 'damaged', "hasn't", 'delayed'],
  catalogGroundingGate: true,
  // Capped at four digits so five-digit order ids ground through orders.
  productIdPatterns: ['\\b[A-Z]{2,4}-\\d{3,4}\\b', '\\b[A-Z]{2,4}-[A-Z]{2,6}-\\d{2,4}(?:-[A-Z0-9]{2,6})?\\b'],
};

export function shoppingConfig(overrides: Partial<ShoppingAgentConfig> = {}): ShoppingAgentConfig {
  return { ...SHOPPING_CONFIG_DEFAULTS, ...overrides };
}

/** Names the tool builder leaves out for the systems switched off. */
export function absentShoppingTools(config: ShoppingAgentConfig): Set<string> {
  const names = new Set<string>();
  if (!config.enableCart) for (const n of ['get_cart', 'add_to_cart', 'update_cart_item', 'remove_from_cart', 'checkout']) names.add(n);
  if (!config.enableOrders) for (const n of ['get_orders', 'get_order_status', 'present_order_status']) names.add(n);
  if (!config.enablePolicies) names.add('search_policies');
  if (!config.enableFulfillment) names.add('get_fulfillment_options');
  return names;
}
