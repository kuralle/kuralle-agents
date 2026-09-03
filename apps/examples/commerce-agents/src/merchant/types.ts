// Merchant domain types shared by the tools, the MerchantBackend interface, and the
// examples: listings, metrics, analysis results, inventory and order health, pricing,
// campaigns, staged changes, and session state.

import { z } from 'zod';
import { remember, type ClockContext } from '../common/types.js';

export type ListingStatus = 'active' | 'paused' | 'draft' | 'out_of_stock';
export type ContentQuality = 'good' | 'needs_work' | 'poor';

export interface Listing {
  listing_id: string;
  title: string;
  status: ListingStatus;
  price: number;
  currency: string;
  stock: number;
  category?: string;
  content_quality?: ContentQuality;
  attributes: Record<string, string>;
  image_url?: string;
  short_description?: string;
  options: Record<string, string[]>;
  option_values: Record<string, string>;
  variant_of?: string;
}

export interface ListingDetails extends Listing {
  long_description?: string;
  /** Buyer-authored text. */
  review_snippets: string[];
  sales_last_30d?: number;
  return_rate_pct?: number;
  missing_attributes: string[];
  variants: Listing[];
}

export function listingHasOptions(listing: Listing): boolean {
  return Object.keys(listing.options).length > 0;
}

export const listingFiltersSchema = z
  .object({
    status: z.enum(['active', 'paused', 'draft', 'out_of_stock']).describe('Listing status to match.').optional(),
    category: z.string().describe('Catalog category name.').optional(),
    max_stock: z.number().int().min(0).describe('Only listings at or below this stock level.').optional(),
    content_quality: z.enum(['good', 'needs_work', 'poor']).describe('Content-quality flag to match; needs_work or poor for audits.').optional(),
    sort: z.enum(['relevance', 'sales_desc', 'stock_asc', 'price_desc', 'price_asc']).describe('Result order; relevance when omitted.').optional(),
  })
  .describe('Constraints the operator stated; with an empty query they scan everything.');

export type ListingFilters = z.infer<typeof listingFiltersSchema>;

export interface AlertCounts {
  low_stock: number;
  slow_movers: number;
  order_issues: number;
  pending_changes: number;
}

/** A figure the store's systems cannot supply is null, never a stand-in zero, and `note` says why. */
export interface BusinessSnapshot {
  period: string;
  compare_to?: string;
  sales: number;
  orders: number;
  traffic?: number | null;
  conversion_rate?: number | null;
  average_order_value?: number | null;
  sales_change_pct?: number | null;
  orders_change_pct?: number | null;
  traffic_change_pct?: number | null;
  conversion_change_pct?: number | null;
  currency: string;
  alerts: AlertCounts;
  note?: string;
}

export interface MetricPoint {
  date: string;
  value: number;
}

export interface MetricSeries {
  metric: string;
  unit?: string;
  granularity: 'day' | 'week' | 'month';
  period?: string;
  segment?: string;
  points: MetricPoint[];
  note?: string;
}

// ---------------------------------------------------------------------------
// Analysis (the run_analysis delegate's data shapes)
// ---------------------------------------------------------------------------

function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

const RESULT_SERIES_MAX_POINTS = 40;

const metricPointSchema = z.object({ date: z.string(), value: z.number() });

export const analysisFigureSchema = z
  .object({
    label: z.string(),
    value: z.number(),
    unit: z.string().nullish(),
    change_pct: z.number().nullish(),
    note: z.string().nullish(),
  })
  .transform((figure) => ({
    label: truncate(figure.label, 80),
    value: figure.value,
    unit: figure.unit ? truncate(figure.unit, 16) : undefined,
    change_pct: figure.change_pct ?? undefined,
    note: figure.note ? truncate(figure.note, 140) : undefined,
  }));

export type AnalysisFigure = z.infer<typeof analysisFigureSchema>;

const derivedSeriesSchema = z
  .object({
    metric: z.string(),
    unit: z.string().nullish(),
    granularity: z.enum(['day', 'week', 'month']).nullish(),
    period: z.string().nullish(),
    segment: z.string().nullish(),
    points: z.array(metricPointSchema),
  })
  .transform((series): MetricSeries => {
    let points = series.points;
    if (points.length > RESULT_SERIES_MAX_POINTS) {
      const stride = (points.length - 1) / (RESULT_SERIES_MAX_POINTS - 1);
      const kept = Array.from({ length: RESULT_SERIES_MAX_POINTS - 1 }, (_, i) => points[Math.round(i * stride)]!);
      kept.push(points[points.length - 1]!);
      points = kept;
    }
    return {
      metric: truncate(series.metric, 60),
      unit: series.unit ?? undefined,
      granularity: series.granularity ?? 'day',
      period: series.period ?? undefined,
      segment: series.segment ?? undefined,
      points,
    };
  });

/** What the analysis delegate submits. The validators clip oversize text, lists, and series
 *  instead of rejecting them, because a rejected submission costs another full generation. */
export const analysisResultSchema = z
  .object({
    question: z.string(),
    headline: z.string(),
    findings: z.array(z.string()).nullish(),
    figures: z.array(analysisFigureSchema).nullish(),
    derived_series: z.array(derivedSeriesSchema).nullish(),
    caveats: z.array(z.string()).nullish(),
    method_note: z.string().nullish(),
  })
  .transform((result) => ({
    analysis_id: undefined as string | undefined,
    question: truncate(result.question, 300),
    headline: truncate(result.headline, 200),
    findings: (result.findings ?? []).slice(0, 8).map((line) => truncate(line, 300)),
    figures: (result.figures ?? []).slice(0, 8),
    derived_series: (result.derived_series ?? []).slice(0, 4),
    caveats: (result.caveats ?? []).slice(0, 4).map((line) => truncate(line, 300)),
    method_note: result.method_note ? truncate(result.method_note, 300) : undefined,
  }));

export type AnalysisResult = z.infer<typeof analysisResultSchema>;

export interface AnalysisTable {
  columns: string[];
  rows: unknown[][];
  row_count: number;
  truncated: boolean;
  note?: string;
}

// ---------------------------------------------------------------------------
// Inventory and order health
// ---------------------------------------------------------------------------

export interface InventoryAlert {
  listing_id: string;
  title: string;
  kind: 'low_stock' | 'slow_mover';
  option_values?: Record<string, string>;
  variant_of?: string;
  stock: number;
  threshold?: number | null;
  days_of_cover?: number | null;
  sales_last_30d?: number | null;
  storefront_visible?: boolean | null;
}

export interface OrderIssue {
  issue_id: string;
  order_id: string;
  kind: 'delayed' | 'return_spike' | 'buyer_message' | 'damaged';
  summary: string;
  listing_id?: string;
  /** Customer-authored text. */
  buyer_message_excerpt?: string;
  opened_at?: string;
}

// ---------------------------------------------------------------------------
// Pricing and campaigns
// ---------------------------------------------------------------------------

/** Server-computed context for judging a price move. Verticals add fields of their own
 *  (occupancy, subscriber, pacing summaries); every field is serialized to the model. */
export interface PricingContext {
  listing_id: string;
  current_price: number;
  currency: string;
  unit_cost?: number | null;
  margin_pct?: number | null;
  min_price?: number | null;
  max_price?: number | null;
  max_price_delta_pct?: number | null;
  max_promotion_discount_pct?: number | null;
  min_price_basis?: 'cost' | 'policy' | null;
  demand_signal?: 'rising' | 'steady' | 'falling' | null;
  last_changed?: string | null;
  option_values?: Record<string, string>;
  variants?: PricingContext[];
  [extra: string]: unknown;
}

export interface Campaign {
  campaign_id: string;
  name: string;
  status: 'draft' | 'active' | 'paused' | 'ended';
  objective?: string;
  channel?: string;
  budget: number;
  spend?: number | null;
  revenue?: number | null;
  currency: string;
  starts?: string;
  ends?: string;
}

export interface DataLimitation {
  source: string;
  note: string;
}

// ---------------------------------------------------------------------------
// Staged-change inputs (what the agent supplies to the stage_* tools)
// ---------------------------------------------------------------------------

export const priceUpdateItemSchema = z.object({
  listing_id: z.string().describe("listing_id, or a variant's id."),
  new_price: z.number().gt(0).describe("New price in the listing's currency."),
});
export type PriceUpdateItem = z.infer<typeof priceUpdateItemSchema>;

export const inventoryActionItemSchema = z.object({
  listing_id: z.string().describe("listing_id, or a variant's id."),
  action: z.enum(['restock', 'pause', 'activate']).describe('What to do with the listing.'),
  quantity: z.number().int().min(0).describe('Units to add; restock only.').optional(),
});
export type InventoryActionItem = z.infer<typeof inventoryActionItemSchema>;

export const NIGHTS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

export const promotionDraftSchema = z.object({
  name: z.string().max(80).describe('Name the operator will recognize in the queue.'),
  listing_ids: z.array(z.string()).min(1).describe('Listings in scope, from a catalog read this session.'),
  discount_pct: z.number().min(-90).max(90).describe('Percent off for the window; negative raises the price.'),
  starts: z.string().describe('First day, ISO date (YYYY-MM-DD).'),
  ends: z.string().describe('Last day, ISO date (YYYY-MM-DD).'),
  nights: z.array(z.enum(NIGHTS)).describe('Limit the move to these nights of the week.').optional(),
});
export type PromotionDraft = z.infer<typeof promotionDraftSchema>;

export const campaignDraftSchema = z.object({
  campaign_id: z.string().describe('Existing campaign to change; omit for a new draft.').optional(),
  name: z.string().max(80).describe('Campaign name.'),
  objective: z.string().max(200).describe('The one measurable the campaign should move.').optional(),
  audience: z.string().max(300).describe('Who it should reach, written as intent.').optional(),
  budget: z.number().min(0).describe("Total budget in the store's currency.").optional(),
  copy_text: z.string().max(600).describe('The draft copy, facts from the listing records.').optional(),
  starts: z.string().describe('First day, ISO date (YYYY-MM-DD).').optional(),
  ends: z.string().describe('Last day, ISO date (YYYY-MM-DD).').optional(),
});
export type CampaignDraft = z.infer<typeof campaignDraftSchema>;

// ---------------------------------------------------------------------------
// Staged changes (the propose → preview → approve → apply gate)
// ---------------------------------------------------------------------------

export type ChangeKind = 'listing_update' | 'price_update' | 'inventory_action' | 'promotion' | 'campaign';
export type ChangeStatus = 'staged' | 'applied' | 'discarded';
export type ActorKind = 'operator' | 'agent';

export interface ChangeItem {
  target: string;
  field: string;
  before?: unknown;
  after?: unknown;
}

/** A proposed write awaiting approval of its `change_id`. The money fields are backend-computed;
 *  a margin figure is null when an item's cost is unknown, never computed from an assumed cost. */
export interface StagedChange {
  change_id: string;
  kind: ChangeKind;
  status: ChangeStatus;
  summary: string;
  items: ChangeItem[];
  created_at: string;
  created_by: string;
  created_by_kind: ActorKind;
  applied_at?: string;
  applied_by?: string;
  discarded_at?: string;
  discarded_by?: string;
  discarded_by_kind?: ActorKind;
  guardrail_notes: string[];
  currency?: string;
  margin_impact?: number | null;
  margin_before_pct?: number | null;
  margin_after_pct?: number | null;
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

/** `operator` is stamped onto staged and applied changes, so the host derives it from its
 *  own authentication. */
export interface MerchantSessionContext extends ClockContext {
  sessionId: string;
  merchantId: string;
  operator: string;
}

/** Per-session state, held on the Kuralle session. The `seen_*` maps and `latest_snapshot`
 *  are the provenance record: staging accepts only listing ids that tools returned this
 *  session, apply and discard accept only change ids that tools returned, and presentation
 *  payloads are enriched from these records rather than from tool arguments. */
export interface MerchantSessionState {
  seen_listings: Record<string, Listing>;
  /** Ids whose full record get_listing returned this session; stage_listing_update needs it. */
  read_listings: string[];
  seen_changes: Record<string, StagedChange>;
  latest_snapshot: BusinessSnapshot | null;
  seen_series: Record<string, MetricSeries>;
  seen_campaigns: Record<string, Campaign>;
  seen_analyses: Record<string, AnalysisResult>;
  analyses_run: number;
  /** Change ids the host has recorded an approval for; written only by host code. */
  approved_change_ids: string[];
  /** Change ids whose discard the operator triggered on a host surface; written only by the host. */
  host_action_change_ids: string[];
  /** Turn-scoped: the host resets it before each turn; the executor caps delegate calls with it. */
  delegate_calls_this_turn?: number;
}

export function emptyMerchantState(): MerchantSessionState {
  return {
    seen_listings: {},
    read_listings: [],
    seen_changes: {},
    latest_snapshot: null,
    seen_series: {},
    seen_campaigns: {},
    seen_analyses: {},
    analyses_run: 0,
    approved_change_ids: [],
    host_action_change_ids: [],
  };
}

function listingRow(listing: Listing): Listing {
  return {
    listing_id: listing.listing_id,
    title: listing.title,
    status: listing.status,
    price: listing.price,
    currency: listing.currency,
    stock: listing.stock,
    category: listing.category,
    content_quality: listing.content_quality,
    attributes: { ...listing.attributes },
    image_url: listing.image_url,
    short_description: listing.short_description,
    options: { ...listing.options },
    option_values: { ...listing.option_values },
    variant_of: listing.variant_of,
  };
}

export function rememberListings(state: MerchantSessionState, listings: readonly Listing[]): void {
  for (const listing of listings) remember(state.seen_listings, listing.listing_id, listingRow(listing));
}

/** Record a full get_listing read; a family's variants enter provenance with it. */
export function rememberListingRecord(state: MerchantSessionState, listing: ListingDetails): void {
  remember(state.seen_listings, listing.listing_id, listingRow(listing));
  if (!state.read_listings.includes(listing.listing_id)) state.read_listings.push(listing.listing_id);
  rememberListings(state, listing.variants);
}

export function rememberChange(state: MerchantSessionState, change: StagedChange): void {
  remember(state.seen_changes, change.change_id, change);
}

export function rememberSnapshot(state: MerchantSessionState, snapshot: BusinessSnapshot): void {
  state.latest_snapshot = snapshot;
}

export function rememberSeries(state: MerchantSessionState, series: MetricSeries): void {
  const key = series.segment ? `${series.metric}:${series.segment}` : series.metric;
  remember(state.seen_series, key, series);
}

export function rememberCampaigns(state: MerchantSessionState, campaigns: readonly Campaign[]): void {
  for (const campaign of campaigns) remember(state.seen_campaigns, campaign.campaign_id, campaign);
}

/** Ids are assigned here rather than by the model, so an id the model invents has no record. */
export function rememberAnalysis(state: MerchantSessionState, result: AnalysisResult): string {
  state.analyses_run += 1;
  const analysisId = `AN-${state.analyses_run}`;
  result.analysis_id = analysisId;
  remember(state.seen_analyses, analysisId, result);
  return analysisId;
}
