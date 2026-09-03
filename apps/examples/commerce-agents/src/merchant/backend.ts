// The MerchantBackend interface: the one integration surface an adopter implements, mapping
// each method onto their analytics, catalog, inventory, order, pricing, and campaign systems.

import type {
  ActorKind,
  AnalysisTable,
  BusinessSnapshot,
  Campaign,
  CampaignDraft,
  InventoryActionItem,
  InventoryAlert,
  Listing,
  ListingDetails,
  ListingFilters,
  MerchantSessionContext,
  MetricSeries,
  OrderIssue,
  PriceUpdateItem,
  PricingContext,
  PromotionDraft,
  StagedChange,
} from './types.js';

/** The change id is unknown or not in a state that allows the transition; backends also raise
 *  it for operations their systems lack. The executor relays the message. */
export class ChangeNotApplicable extends Error {
  override readonly name = 'ChangeNotApplicable';
}

/** Reads are free to call; `stage*` methods record a proposal without touching live state;
 *  only `applyChange` mutates anything, and only for a change that is currently staged. */
export interface MerchantBackend {
  getBusinessSnapshot(session: MerchantSessionContext, period?: string): Promise<BusinessSnapshot>;
  queryMetrics(
    session: MerchantSessionContext,
    metric: string,
    period: string | undefined,
    granularity: string,
    segment: string | undefined,
  ): Promise<MetricSeries>;
  getCampaignPerformance(session: MerchantSessionContext, campaignId?: string): Promise<Campaign[]>;

  searchListings(session: MerchantSessionContext, query: string, filters: ListingFilters | undefined, limit: number): Promise<Listing[]>;
  getListing(session: MerchantSessionContext, listingId: string): Promise<ListingDetails | null>;

  getInventoryAlerts(session: MerchantSessionContext): Promise<InventoryAlert[]>;
  getOrderIssues(session: MerchantSessionContext): Promise<OrderIssue[]>;

  getPricingContext(session: MerchantSessionContext, listingId: string): Promise<PricingContext | null>;

  stageListingUpdate(session: MerchantSessionContext, listingId: string, fields: Record<string, unknown>, note?: string): Promise<StagedChange>;
  stagePriceUpdate(session: MerchantSessionContext, items: PriceUpdateItem[], note?: string): Promise<StagedChange>;
  stageInventoryAction(session: MerchantSessionContext, items: InventoryActionItem[], note?: string): Promise<StagedChange>;
  stagePromotion(session: MerchantSessionContext, promotion: PromotionDraft): Promise<StagedChange>;
  stageCampaign(session: MerchantSessionContext, campaign: CampaignDraft): Promise<StagedChange>;
  getPendingChanges(session: MerchantSessionContext): Promise<StagedChange[]>;
  /** The platform write. Refuse a change that is not currently staged; throw on a failed write. */
  applyChange(session: MerchantSessionContext, changeId: string): Promise<StagedChange>;
  discardChange(session: MerchantSessionContext, changeId: string, actorKind: ActorKind): Promise<StagedChange>;

  /** Optional: run one read-only query for the analysis delegate and return a capped table. */
  executeAnalysisQuery?(session: MerchantSessionContext, sql: string): Promise<AnalysisTable | null>;
  /** Optional: the queryable tables and columns, given to the delegate as fenced reference data. */
  getAnalysisSchema?(session: MerchantSessionContext): Promise<string | null>;
  /** Optional store context for the dynamic prompt block; sent every request, so keep it small. */
  getMerchantContext?(session: MerchantSessionContext): Promise<Record<string, unknown> | null>;
}
