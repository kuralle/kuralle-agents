import { BASE_CONFIG_DEFAULTS, type BaseAgentConfig } from '../common/config.js';

export interface MerchantAgentConfig extends BaseAgentConfig {
  // The analysis delegate. (prompt: enableAnalysis)
  enableAnalysis: boolean;
  /** With a backend that supports queries, leaves the per-series read tools off the delegate. */
  analysisSqlOnly: boolean;
  maxAnalysisIterations: number;
  analysisTimeoutMs: number;
  maxDelegateCallsPerTurn: number;
  maxAnalysisRows: number;
  maxAnalysisTableChars: number;
  analysisQueryTimeoutMs: number;

  // Systems the store operates. (prompt)
  enableListingEdits: boolean;
  enableInventory: boolean;
  enablePricing: boolean;
  enableCampaigns: boolean;

  // Guardrails, checked when a change is staged and again before it is applied.
  maxItemsPerChange: number;
  maxPriceDeltaPct: number;
  maxPromotionDiscountPct: number;
  maxRestockQuantity: number;
  maxCampaignBudget: number;
  maxListingFieldChars: number;
  protectedFields: readonly string[];
  priceBearingFields: readonly string[];
  listingUpdateBlockedFields: readonly string[];

  // Approval. (prompt) With `requireHostApproval` on, apply_change succeeds only for ids the
  // host marked approved; off, the model may apply after an approval typed in chat, and the
  // tool pauses on a Kuralle approval interrupt the host resolves.
  requireHostApproval: boolean;
  approvalSurface: string;
  stageShowsPreview: boolean;

  // Grounding gates.
  metricsGroundingGate: boolean;
  metricsIntentTerms: readonly string[];
  metricsIntentCues: readonly string[];
  stagingFollowthroughGate: boolean;
  changeIntentTerms: readonly string[];
  changeIntentCues: readonly string[];
  queueGroundingGate: boolean;
  applyIntentPhrases: readonly string[];
}

export const MERCHANT_CONFIG_DEFAULTS: MerchantAgentConfig = {
  ...BASE_CONFIG_DEFAULTS,
  assistantName: 'the merchant assistant',
  brandVoice: 'plain and specific, numbers first',
  enableAnalysis: false,
  analysisSqlOnly: true,
  maxAnalysisIterations: 8,
  analysisTimeoutMs: 120_000,
  maxDelegateCallsPerTurn: 2,
  maxAnalysisRows: 200,
  maxAnalysisTableChars: 8_000,
  analysisQueryTimeoutMs: 10_000,
  enableListingEdits: true,
  enableInventory: true,
  enablePricing: true,
  enableCampaigns: true,
  maxItemsPerChange: 25,
  maxPriceDeltaPct: 20,
  maxPromotionDiscountPct: 50,
  maxRestockQuantity: 500,
  maxCampaignBudget: 10_000,
  maxListingFieldChars: 2000,
  protectedFields: ['listing_id', 'currency', 'tax_category', 'compliance_notes'],
  priceBearingFields: ['price'],
  listingUpdateBlockedFields: ['price', 'stock'],
  requireHostApproval: true,
  approvalSurface: "the host application's approval control",
  stageShowsPreview: true,
  metricsGroundingGate: true,
  metricsIntentTerms: [
    'sales', 'revenue', 'orders', 'traffic', 'conversion', 'aov', 'average order value', 'performance', 'performing',
    'trend', 'trending', 'growth', 'drop', 'dropped', 'spike', 'returns rate', 'return rate', 'margin', 'margins',
    'profit', 'best seller', 'best sellers', 'slow mover', 'slow movers', 'sell-through', 'campaign performance',
    'ad spend', 'return on ad spend', 'roas',
  ],
  metricsIntentCues: [
    '?', 'how', 'what', 'why', 'show me', 'compare', 'summarize', 'summary', 'report', 'this week', 'last week',
    'this month', 'last month', 'yesterday', 'today', 'vs', 'versus',
  ],
  stagingFollowthroughGate: true,
  changeIntentTerms: [
    'price', 'prices', 'pricing', 'reprice', 'markdown', 'mark down', 'discount', 'promotion', 'promo', 'rate',
    'nightly rate', 'restock', 'listing', 'listings', 'title', 'titles', 'description', 'descriptions', 'category', 'copy',
  ],
  changeIntentCues: [
    'take', 'drop', 'cut', 'set', 'lower', 'raise', 'reduce', 'increase', 'bump', 'change', 'update', 'move', 'stage',
    'bring down', 'knock', 'append', 'rewrite', 'revise', 'add', 'fix',
  ],
  queueGroundingGate: true,
  applyIntentPhrases: ['apply', 'put it through', 'put through', 'push it through', 'push through'],
};

export function merchantConfig(overrides: Partial<MerchantAgentConfig> = {}): MerchantAgentConfig {
  return { ...MERCHANT_CONFIG_DEFAULTS, ...overrides };
}

export function stagesChanges(config: MerchantAgentConfig): boolean {
  return config.enableListingEdits || config.enableInventory || config.enablePricing || config.enableCampaigns;
}

export function absentMerchantTools(config: MerchantAgentConfig): Set<string> {
  const names = new Set<string>();
  if (!config.enableListingEdits) names.add('stage_listing_update');
  if (!config.enableInventory) for (const n of ['get_inventory_alerts', 'get_order_issues', 'stage_inventory_action']) names.add(n);
  if (!config.enablePricing) for (const n of ['get_pricing_context', 'stage_price_update', 'stage_promotion']) names.add(n);
  if (!config.enableCampaigns) for (const n of ['get_campaign_performance', 'stage_campaign']) names.add(n);
  if (!stagesChanges(config)) for (const n of ['get_pending_changes', 'apply_change', 'discard_change', 'present_change_preview']) names.add(n);
  return names;
}
