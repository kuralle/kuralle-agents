// The entertainment example's MerchantBackend: the promoter fixtures in data/ (sales metrics,
// the pacing and allocation book, campaigns, fan messages) over the same ticketing engine the
// storefront sells from. A tier's stock is the engine's live open count; a restock releases
// held seats and applies as real capacity; a price move keeps the itemized fees fixed and
// moves the face value; pausing a tier on sale is refused; pacing compares live counts
// against a baseline of comparable events.

import { daysBetween, isoDate, parseIsoDate, round1, round2 } from '../../common/types.js';
import { findById, loadJson, shiftDay } from '../../demo/fixtures.js';
import type { DemoMerchant } from '../../demo/host.js';
import {
  alertCounts,
  applyCampaignItem,
  filterListings,
  isBrowse,
  loadCampaigns,
  loadIssues,
  marginPct,
  metricWindow,
  namedIds,
  rebaseDaily,
  snapshotOf,
  stageCampaignDraft,
  stagedPromotionWindows,
  windowDays,
  type DailyRows,
} from '../../demo/merchantFixtures.js';
import { ChangeNotApplicable } from '../../merchant/backend.js';
import { ChangeLedger, GuardrailViolation } from '../../merchant/changes.js';
import { merchantConfig, type MerchantAgentConfig } from '../../merchant/config.js';
import type {
  ActorKind,
  AlertCounts,
  BusinessSnapshot,
  Campaign,
  CampaignDraft,
  ChangeItem,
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
} from '../../merchant/types.js';
import { DATA_DIR, MockTicketing } from './mockTicketing.js';

const NEARLY_SOLD_OUT_FLOOR = 12;
const UNDER_PACE_ALERT_PTS = 15;
const FEE_ATTRS = ['service_fee_usd', 'facility_fee_usd', 'processing_fee_usd'];
const HOUSE_COST_SHARE = 0.68;
const RELEASABLE_BUCKETS = ['promoter_hold', 'production_hold'];
const MONEY_METRICS = new Set(['sales', 'gross', 'average_order_value', 'aov', 'average_ticket_price']);

interface PacingTier {
  product_id: string;
  weekly_sold_cum: Array<{ week_start: string; sold_cum: number }>;
  allocations: Record<string, number>;
}

interface PacingEvent {
  event_id: string;
  event_date: string;
  on_sale_date: string;
  baseline_kind?: string;
  tiers: PacingTier[];
}

export class MockTicketingMerchant implements DemoMerchant {
  readonly config: MerchantAgentConfig;
  readonly ledger: ChangeLedger;
  readonly promoterName: string;
  private readonly daily: DailyRows;
  private readonly currency: string;
  private readonly baselines: Record<string, Array<[number, number]>>;
  private readonly events = new Map<string, PacingEvent>();
  private readonly allocations = new Map<string, Record<string, number>>();
  private readonly tierHistory = new Map<string, Array<{ week_start: string; sold_cum: number }>>();
  private readonly tierEvent = new Map<string, string>();
  private readonly campaigns: Map<string, Campaign>;
  private readonly issues: OrderIssue[];
  private readonly listingState = new Map<string, Record<string, unknown>>();
  readonly promoWindows = new Map<string, Array<Record<string, unknown>>>();
  private readonly promotionWindows = new Map<string, Record<string, unknown>>();

  constructor(
    readonly storefront: MockTicketing,
    config?: MerchantAgentConfig,
    dataDir: string = DATA_DIR,
  ) {
    this.config = config ?? merchantConfig({ brandName: storefront.storeName });
    this.ledger = new ChangeLedger(this.config);
    const metrics = loadJson(dataDir, 'merchant_metrics.json');
    this.daily = rebaseDaily(metrics.daily as DailyRows);
    this.currency = String(metrics.currency ?? 'USD');
    const pacing = loadJson(dataDir, 'merchant_pacing.json');
    this.promoterName = String(pacing.promoter ?? 'ACME Tickets promoter');
    this.baselines = (pacing.baselines as Record<string, Array<[number, number]>>) ?? {};
    const shift = storefront.calendarShift;
    for (const raw of pacing.events as PacingEvent[]) {
      const event: PacingEvent = {
        ...raw,
        event_date: shift ? shiftDay(raw.event_date, shift) : raw.event_date,
        on_sale_date: shift ? shiftDay(raw.on_sale_date, shift) : raw.on_sale_date,
        tiers: raw.tiers.map((tier) => ({
          ...tier,
          weekly_sold_cum: tier.weekly_sold_cum.map((w) => ({ ...w, week_start: shift ? shiftDay(w.week_start, shift) : w.week_start })),
        })),
      };
      this.events.set(event.event_id, event);
      for (const tier of event.tiers) {
        this.allocations.set(tier.product_id, { ...tier.allocations });
        this.tierHistory.set(tier.product_id, [...tier.weekly_sold_cum]);
        this.tierEvent.set(tier.product_id, event.event_id);
      }
    }
    this.campaigns = loadCampaigns(dataDir);
    this.issues = loadIssues(dataDir);
  }

  // ------------------------------------------------------------------
  // Listings
  // ------------------------------------------------------------------

  private stateRow(productId: string): Record<string, unknown> {
    let row = this.listingState.get(productId);
    if (!row) {
      row = { product_id: productId, content_quality: 'good', missing_attributes: [] };
      this.listingState.set(productId, row);
    }
    return row;
  }

  private listing(productId: string): Listing | null {
    const product = this.storefront.products.get(productId);
    if (!product || !this.tierEvent.has(productId)) return null;
    const row = this.stateRow(productId);
    const remaining = this.storefront.engine.remaining(productId);
    return {
      listing_id: product.product_id,
      title: product.title,
      status: remaining === 0 ? 'out_of_stock' : 'active',
      price: product.price,
      currency: product.currency,
      stock: remaining,
      category: product.category,
      content_quality: (row.content_quality as Listing['content_quality']) ?? 'good',
      attributes: { ...product.attributes },
      image_url: product.image_url,
      short_description: product.short_description,
      options: {},
      option_values: {},
    };
  }

  allListings(): Listing[] {
    return this.portfolioIds()
      .map((id) => this.listing(id))
      .filter((l): l is Listing => Boolean(l))
      .sort((a, b) => a.listing_id.localeCompare(b.listing_id));
  }

  // ------------------------------------------------------------------
  // Pacing
  // ------------------------------------------------------------------

  /** The tiers the box office manages: the primary ticket listings, never fan resale. */
  private portfolioIds(): string[] {
    return [...this.tierEvent.keys()].filter((pid) => this.storefront.products.has(pid));
  }

  private today(): Date {
    return new Date(`${isoDate(this.storefront.engine.now())}T00:00:00Z`);
  }

  private daysToEvent(eventId: string): number {
    return daysBetween(this.today(), parseIsoDate(this.events.get(eventId)!.event_date)!);
  }

  private baselineAt(kind: string, daysBefore: number): number | null {
    const points = this.baselines[kind];
    if (!points?.length) return null;
    if (daysBefore >= points[0]![0]) return points[0]![1];
    for (let i = 0; i + 1 < points.length; i += 1) {
      const [d1, p1] = points[i]!;
      const [d2, p2] = points[i + 1]!;
      if (d2 <= daysBefore && daysBefore <= d1) {
        const span = d1 - d2;
        const t = span ? (d1 - daysBefore) / span : 1;
        return round1(p1 + (p2 - p1) * t);
      }
    }
    return 100;
  }

  private tierPacing(productId: string): Record<string, unknown> | null {
    const eventId = this.tierEvent.get(productId);
    const product = this.storefront.products.get(productId);
    if (!eventId || !product) return null;
    const event = this.events.get(eventId)!;
    const engine = this.storefront.engine;
    const capacity = engine.capacity(productId);
    const sold = engine.sold(productId);
    const remaining = engine.remaining(productId);
    const sellThrough = capacity ? round1((sold / capacity) * 100) : 0;
    const daysToEvent = this.daysToEvent(eventId);
    const baseline = this.baselineAt(event.baseline_kind ?? '', Math.max(daysToEvent, 0));
    const history = this.tierHistory.get(productId) ?? [];
    const weeklyPace = history.length >= 5 ? round1((history[history.length - 1]!.sold_cum - history[history.length - 5]!.sold_cum) / 4) : null;
    const eventDate = parseIsoDate(event.event_date)!;
    const weeklyBaseline = history.map((week) => {
      const weekEnd = new Date(parseIsoDate(week.week_start)!.getTime() + 6 * 86_400_000);
      return this.baselineAt(event.baseline_kind ?? '', Math.max(daysBetween(weekEnd, eventDate), 0));
    });
    return {
      product_id: productId,
      tier: product.attributes.tier,
      tier_code: product.attributes.tier_code,
      weekly_baseline_pct: weeklyBaseline,
      price: product.price,
      currency: product.currency,
      capacity,
      sold,
      remaining,
      sell_through_pct: sellThrough,
      baseline_pct: baseline,
      pace_vs_baseline_pts: baseline === null ? null : round1(sellThrough - baseline),
      waitlist_depth: engine.waitlistDepth(productId),
      holds: { ...(this.allocations.get(productId) ?? {}) },
      weekly_sold_cum: history.map((w) => ({ ...w })),
      recent_weekly_sales: weeklyPace,
    };
  }

  eventPacingRows(eventIds: string[]): Array<Record<string, unknown>> {
    const rows: Array<Record<string, unknown>> = [];
    for (const eventId of eventIds) {
      const event = this.events.get(eventId);
      if (!event) continue;
      const tiers = event.tiers.map((t) => this.tierPacing(t.product_id)).filter((p): p is Record<string, unknown> => p !== null);
      const attributes = this.storefront.products.get(event.tiers[0]!.product_id)?.attributes ?? {};
      rows.push({
        event_id: eventId,
        event_name: attributes.event_name ?? eventId,
        venue: attributes.venue,
        venue_id: attributes.venue_id,
        city: attributes.city,
        event_date: event.event_date,
        on_sale_date: event.on_sale_date,
        days_to_event: this.daysToEvent(eventId),
        baseline_kind: event.baseline_kind,
        tiers,
      });
    }
    return rows;
  }

  pacingOverview(): Record<string, unknown> {
    const events = this.eventPacingRows([...this.events.keys()]);
    const venues: Record<string, unknown> = {};
    for (const event of events) {
      const venueId = event.venue_id as string | undefined;
      if (venueId && this.storefront.venues.has(venueId)) venues[venueId] = { ...this.storefront.venues.get(venueId)! };
    }
    return { events, staged_windows: this.stagedPromotionWindows(), venues };
  }

  stagedPromotionWindows(): Array<Record<string, unknown>> {
    return stagedPromotionWindows(this.ledger, this.promotionWindows);
  }

  todaySnapshot(): Record<string, unknown> | null {
    const upcoming = [...this.events.keys()].filter((id) => this.daysToEvent(id) >= 0).sort((a, b) => this.daysToEvent(a) - this.daysToEvent(b)).slice(0, 3);
    if (!upcoming.length) return null;
    const engine = this.storefront.engine;
    return {
      upcoming: upcoming.map((eventId) => {
        const event = this.events.get(eventId)!;
        const tierIds = event.tiers.map((t) => t.product_id);
        const attributes = this.storefront.products.get(tierIds[0]!)?.attributes ?? {};
        return {
          event_id: eventId,
          event_name: attributes.event_name ?? eventId,
          venue: attributes.venue,
          event_date: event.event_date,
          days_to_event: this.daysToEvent(eventId),
          sold: tierIds.reduce((s, pid) => s + engine.sold(pid), 0),
          capacity: tierIds.reduce((s, pid) => s + engine.capacity(pid), 0),
          remaining: tierIds.reduce((s, pid) => s + engine.remaining(pid), 0),
          waitlist_depth: tierIds.reduce((s, pid) => s + engine.waitlistDepth(pid), 0),
        };
      }),
    };
  }

  // ------------------------------------------------------------------
  // Performance
  // ------------------------------------------------------------------

  private alertCounts(): AlertCounts {
    return alertCounts(this.computeAlerts(), this.issues, this.ledger);
  }

  async getBusinessSnapshot(_session: MerchantSessionContext, period?: string): Promise<BusinessSnapshot> {
    return snapshotOf(this.daily, period, { currency: this.currency, alerts: this.alertCounts() });
  }

  private eventForSegment(segment: string | undefined): string | null {
    if (!segment) return null;
    const cleaned = segment.trim().toLowerCase();
    for (const [eventId, event] of this.events) {
      const name = (this.storefront.products.get(event.tiers[0]!.product_id)?.attributes.event_name ?? '').toLowerCase();
      if (cleaned === eventId.toLowerCase() || (name && (cleaned === name || cleaned === name.replace(/ /g, '-')))) return eventId;
    }
    return null;
  }

  async queryMetrics(_session: MerchantSessionContext, metric: string, period: string | undefined, granularity: string, segment: string | undefined): Promise<MetricSeries> {
    const cleaned = metric.trim().toLowerCase().replace(/ /g, '_').replace(/-/g, '_');
    const segmentCleaned = (segment ?? '').trim() || undefined;
    const eventId = this.eventForSegment(segmentCleaned);
    if (eventId && ['sold', 'sold_cum', 'tickets', 'tickets_sold', 'sell_through', 'sell_through_pct'].includes(cleaned)) {
      const tierIds = this.events.get(eventId)!.tiers.map((t) => t.product_id);
      const histories = tierIds.map((pid) => this.tierHistory.get(pid)).filter((h): h is NonNullable<typeof h> => Boolean(h));
      const longest = histories.reduce((a, b) => (b.length > a.length ? b : a), histories[0] ?? []);
      const weeks = longest.map((e) => e.week_start);
      const capacity = tierIds.reduce((s, pid) => s + this.storefront.engine.capacity(pid), 0);
      const cumAt = (weekStart: string) => histories.reduce((total, history) => total + (history.filter((e) => e.week_start <= weekStart).at(-1)?.sold_cum ?? 0), 0);
      const points: MetricSeries['points'] = [];
      let prev = 0;
      for (const weekStart of weeks) {
        const cum = cumAt(weekStart);
        const value = cleaned === 'tickets' || cleaned === 'tickets_sold' ? cum - prev : cleaned.startsWith('sell_through') ? (capacity ? round1((cum / capacity) * 100) : 0) : cum;
        points.push({ date: weekStart, value });
        prev = cum;
      }
      return {
        metric: cleaned.startsWith('sell_through') ? 'sell_through' : cleaned,
        unit: cleaned.startsWith('sell_through') ? '%' : undefined,
        granularity: 'week',
        period: weeks.length ? `${weeks[0]}/${weeks[weeks.length - 1]}` : undefined,
        segment: eventId,
        points,
      };
    }
    const [current, , label] = metricWindow(this.daily, period ?? 'last_30_days');
    const amphitheater = segmentCleaned?.toLowerCase() === 'amphitheater';
    const n = (r: Record<string, unknown>, k: string) => Number(r[k] ?? 0);
    const valueFor = (rows: DailyRows): number => {
      const sales = rows.reduce((s, r) => s + n(r, amphitheater ? 'amphitheater_sales' : 'sales'), 0);
      const orders = rows.reduce((s, r) => s + n(r, 'orders'), 0);
      const tickets = rows.reduce((s, r) => s + n(r, 'tickets'), 0);
      const traffic = rows.reduce((s, r) => s + n(r, 'traffic'), 0);
      if (cleaned === 'sales' || cleaned === 'gross') return round2(sales);
      if (cleaned === 'orders') return orders;
      if (cleaned === 'tickets' || cleaned === 'tickets_sold') return tickets;
      if (cleaned === 'traffic') return traffic;
      if (cleaned === 'conversion' || cleaned === 'conversion_rate') return traffic ? round2((orders / traffic) * 100) : 0;
      if (cleaned === 'average_order_value' || cleaned === 'aov') return orders ? round2(sales / orders) : 0;
      if (cleaned === 'average_ticket_price') return tickets ? round2(sales / tickets) : 0;
      return round2(sales);
    };
    const points =
      granularity === 'week'
        ? Array.from({ length: Math.ceil(current.length / 7) }, (_, i) => ({ date: String(current[i * 7]!.date), value: valueFor(current.slice(i * 7, i * 7 + 7)) }))
        : current.map((row) => ({ date: String(row.date), value: valueFor([row]) }));
    return {
      metric: cleaned === 'gross' ? 'gross' : cleaned,
      unit: MONEY_METRICS.has(cleaned) ? this.currency : cleaned === 'conversion' || cleaned === 'conversion_rate' ? '%' : undefined,
      granularity: granularity === 'week' ? 'week' : 'day',
      period: label,
      segment: amphitheater ? 'amphitheater' : segmentCleaned,
      points,
    };
  }

  async getCampaignPerformance(_session: MerchantSessionContext, campaignId?: string): Promise<Campaign[]> {
    const campaigns = [...this.campaigns.values()];
    return campaignId ? campaigns.filter((c) => c.campaign_id === campaignId) : campaigns;
  }

  // ------------------------------------------------------------------
  // Catalog
  // ------------------------------------------------------------------

  async searchListings(session: MerchantSessionContext, query: string, filters: ListingFilters | undefined, limit: number): Promise<Listing[]> {
    const portfolio = new Set(this.portfolioIds());
    let listings: Listing[];
    const ids = namedIds(query, portfolio);
    if (ids.length) listings = ids.map((id) => this.listing(id)).filter((l): l is Listing => Boolean(l));
    else if (isBrowse(query)) listings = this.allListings();
    else {
      const products = await this.storefront.searchProducts({ sessionId: session.sessionId, userId: 'merchant-portal' }, query, undefined, Math.max(limit, 8));
      listings = products.filter((p) => portfolio.has(p.product_id)).map((p) => this.listing(p.product_id)).filter((l): l is Listing => Boolean(l));
    }
    return filterListings(listings, filters, limit, (id) => this.storefront.engine.sold(id));
  }

  async getListing(_session: MerchantSessionContext, listingId: string): Promise<ListingDetails | null> {
    const resolved = findById(this.tierEvent, listingId);
    const product = resolved ? this.storefront.products.get(resolved) : undefined;
    if (!product) return null;
    const listing = this.listing(product.product_id);
    if (!listing) return null;
    const row = this.stateRow(product.product_id);
    const weekly = this.tierPacing(product.product_id)?.recent_weekly_sales as number | null | undefined;
    return {
      ...listing,
      long_description: product.long_description,
      review_snippets: product.review_highlights,
      sales_last_30d: weekly != null ? Math.round((weekly * 30) / 7) : undefined,
      missing_attributes: [...((row.missing_attributes as string[]) ?? [])],
      variants: [],
    };
  }

  // ------------------------------------------------------------------
  // Inventory and order health
  // ------------------------------------------------------------------

  private computeAlerts(): InventoryAlert[] {
    const alerts: InventoryAlert[] = [];
    for (const productId of this.portfolioIds()) {
      const pacing = this.tierPacing(productId);
      if (!pacing) continue;
      const capacity = pacing.capacity as number;
      const remaining = pacing.remaining as number;
      const floor = Math.max(NEARLY_SOLD_OUT_FLOOR, Math.floor(capacity / 50));
      const weekly = pacing.recent_weekly_sales as number | null;
      const sales30d = weekly != null ? Math.round((weekly * 30) / 7) : null;
      const title = this.storefront.products.get(productId)!.title;
      if (remaining > 0 && remaining <= floor) {
        alerts.push({ listing_id: productId, title, kind: 'low_stock', stock: remaining, threshold: floor, days_of_cover: weekly ? round1(remaining / (weekly / 7)) : null, sales_last_30d: sales30d, storefront_visible: true });
        continue;
      }
      const pace = pacing.pace_vs_baseline_pts as number | null;
      if (remaining > 0 && pace !== null && pace <= -UNDER_PACE_ALERT_PTS) {
        alerts.push({ listing_id: productId, title, kind: 'slow_mover', stock: remaining, threshold: null, days_of_cover: null, sales_last_30d: sales30d, storefront_visible: true });
      }
    }
    alerts.sort((a, b) => Number(a.kind !== 'slow_mover') - Number(b.kind !== 'slow_mover') || b.stock - a.stock);
    return alerts;
  }

  async getInventoryAlerts(): Promise<InventoryAlert[]> {
    return this.computeAlerts();
  }

  async getOrderIssues(): Promise<OrderIssue[]> {
    return [...this.issues];
  }

  // ------------------------------------------------------------------
  // Pricing
  // ------------------------------------------------------------------

  private feesSum(productId: string): number {
    const product = this.storefront.products.get(productId);
    if (!product) return 0;
    return round2(FEE_ATTRS.reduce((sum, attr) => sum + Number(product.attributes[attr] ?? 0), 0));
  }

  /** The fees at face plus the artist and house share of the face value. */
  private unitCost(productId: string): number | null {
    const product = this.storefront.products.get(productId);
    if (!product) return null;
    const fees = this.feesSum(productId);
    const face = Number(product.attributes.face_price_usd ?? product.price - fees);
    return round2(fees + face * HOUSE_COST_SHARE);
  }

  async getPricingContext(_session: MerchantSessionContext, listingId: string): Promise<PricingContext | null> {
    const resolved = findById(this.tierEvent, listingId);
    if (!resolved) return null;
    const product = this.storefront.products.get(resolved)!;
    const pacing = this.tierPacing(resolved) ?? {};
    const row = this.stateRow(resolved);
    const unitCost = this.unitCost(resolved);
    const pace = pacing.pace_vs_baseline_pts as number | null | undefined;
    const demand = pace == null ? 'steady' : pace <= -UNDER_PACE_ALERT_PTS ? 'falling' : pace >= 10 ? 'rising' : 'steady';
    const eventId = this.tierEvent.get(resolved);
    return {
      listing_id: resolved,
      current_price: product.price,
      currency: product.currency,
      unit_cost: unitCost,
      margin_pct: unitCost ? marginPct(product.price, unitCost) : null,
      min_price: unitCost ? round2(unitCost * 1.05) : null,
      max_price: round2(product.price * 1.25),
      max_price_delta_pct: this.config.maxPriceDeltaPct,
      max_promotion_discount_pct: this.config.maxPromotionDiscountPct,
      demand_signal: demand,
      last_changed: (row.last_price_change as string | undefined) ?? null,
      price_unit: 'per_ticket_all_in',
      event_id: eventId ?? null,
      event_date: eventId ? this.events.get(eventId)!.event_date : null,
      days_to_event: eventId ? this.daysToEvent(eventId) : null,
      capacity: pacing.capacity ?? null,
      sold: pacing.sold ?? null,
      remaining: pacing.remaining ?? null,
      sell_through_pct: pacing.sell_through_pct ?? null,
      baseline_pct: pacing.baseline_pct ?? null,
      pace_vs_baseline_pts: pace ?? null,
      waitlist_depth: pacing.waitlist_depth ?? null,
      holds: pacing.holds ?? {},
      fees_usd: this.feesSum(resolved),
      active_promotions: [...(this.promoWindows.get(resolved) ?? [])],
    };
  }

  // ------------------------------------------------------------------
  // Staged writes
  // ------------------------------------------------------------------

  private faceNote(productId: string, newPrice: number): string {
    const fees = this.feesSum(productId);
    const product = this.storefront.products.get(productId)!;
    const oldFace = Number(product.attributes.face_price_usd ?? product.price - fees);
    return `${productId}: all-in $${product.price.toFixed(2)} → $${newPrice.toFixed(2)}; itemized fees $${fees.toFixed(2)} stay fixed, face value $${oldFace.toFixed(2)} → $${(newPrice - fees).toFixed(2)}`;
  }

  async stageListingUpdate(session: MerchantSessionContext, listingId: string, fields: Record<string, unknown>, note?: string): Promise<StagedChange> {
    const listing = await this.getListing(session, listingId);
    if (!listing) throw new Error(`no listing ${listingId}`);
    const items: ChangeItem[] = Object.entries(fields).map(([name, value]) => ({
      target: listing.listing_id,
      field: name,
      before: (listing as unknown as Record<string, unknown>)[name] ?? listing.attributes[name] ?? null,
      after: value,
    }));
    return this.ledger.stage({ kind: 'listing_update', summary: note ?? `Update listing content on ${listing.listing_id}`, items, actor: session.operator, actorKind: 'agent' });
  }

  /** All-in price moves; a price at or under the fee lines is refused. */
  async stagePriceUpdate(session: MerchantSessionContext, items: PriceUpdateItem[], note?: string): Promise<StagedChange> {
    const changeItems: ChangeItem[] = [];
    let marginImpact = 0;
    const margins: Array<[number, number]> = [];
    const notes: string[] = [];
    let currency: string | undefined;
    for (const item of items) {
      const resolved = findById(this.tierEvent, item.listing_id);
      if (!resolved) throw new Error(`no listing ${item.listing_id}`);
      const product = this.storefront.products.get(resolved)!;
      const fees = this.feesSum(resolved);
      if (item.new_price <= fees) {
        throw new GuardrailViolation([
          `${resolved}: $${item.new_price.toFixed(2)} is at or below the $${fees.toFixed(2)} of itemized pass-through fees — the face value would be zero or negative; price above the fee floor`,
        ]);
      }
      currency ??= product.currency;
      const weekly = (this.tierPacing(resolved)?.recent_weekly_sales as number | null) ?? 0;
      marginImpact += (item.new_price - product.price) * weekly;
      const unitCost = this.unitCost(resolved);
      if (unitCost !== null) margins.push([marginPct(product.price, unitCost), marginPct(item.new_price, unitCost)]);
      notes.push(this.faceNote(resolved, item.new_price));
      changeItems.push({ target: resolved, field: 'price', before: product.price, after: item.new_price });
    }
    return this.ledger.stage({
      kind: 'price_update',
      summary: note ?? `Price update for ${items.length} tier(s)`,
      items: changeItems,
      actor: session.operator,
      actorKind: 'agent',
      currency,
      marginImpact: round2(marginImpact),
      marginBeforePct: margins.length === 1 ? margins[0]![0] : null,
      marginAfterPct: margins.length === 1 ? margins[0]![1] : null,
      guardrailNotes: notes.length ? notes : null,
    });
  }

  private releasable(productId: string): number {
    const allocations = this.allocations.get(productId) ?? {};
    return RELEASABLE_BUCKETS.reduce((sum, bucket) => sum + Number(allocations[bucket] ?? 0), 0);
  }

  /** A restock releases seats from the promoter and production holds; pausing a tier is refused. */
  async stageInventoryAction(session: MerchantSessionContext, items: InventoryActionItem[], note?: string): Promise<StagedChange> {
    const changeItems: ChangeItem[] = [];
    const notes: string[] = [];
    for (const item of items) {
      const resolved = findById(this.tierEvent, item.listing_id);
      if (!resolved) throw new Error(`no listing ${item.listing_id}`);
      if (item.action !== 'restock') {
        throw new ChangeNotApplicable("ACME Tickets doesn't pause tiers mid-sale in this example — right-size the room with hold releases and pricing instead.");
      }
      const quantity = item.quantity ?? 0;
      const releasable = this.releasable(resolved);
      const allocations = this.allocations.get(resolved) ?? {};
      if (quantity < 1) throw new GuardrailViolation(['a release needs a quantity of seats']);
      if (quantity > releasable) {
        throw new GuardrailViolation([
          `${resolved} has ${releasable} releasable seats (promoter hold ${allocations.promoter_hold ?? 0}, production hold ${allocations.production_hold ?? 0}); comps and kills can't be released — reduce the quantity`,
        ]);
      }
      const current = this.storefront.engine.capacity(resolved);
      const promoter = Number(allocations.promoter_hold ?? 0);
      const fromPromoter = Math.min(quantity, promoter);
      const fromProduction = quantity - fromPromoter;
      let source = `${fromPromoter} from the ${promoter}-seat promoter hold`;
      if (fromProduction) source += ` and ${fromProduction} from the ${Number(allocations.production_hold ?? 0)}-seat production hold`;
      notes.push(`${resolved}: releases ${source}; comps (${Number(allocations.comps ?? 0)}) and kills (${Number(allocations.kills ?? 0)}) stay off sale`);
      changeItems.push({ target: resolved, field: 'on_sale_capacity', before: current, after: current + quantity });
    }
    return this.ledger.stage({ kind: 'inventory_action', summary: note ?? `Release held seats on ${items.length} tier(s)`, items: changeItems, actor: session.operator, actorKind: 'agent', guardrailNotes: notes.length ? notes : null });
  }

  /** A dated price step, down (early bird) or up (closeout); the standing price does not move. */
  async stagePromotion(session: MerchantSessionContext, promotion: PromotionDraft): Promise<StagedChange> {
    const days = windowDays(promotion.starts, promotion.ends, 7);
    const items: ChangeItem[] = [];
    let marginImpact = 0;
    const margins: Array<[number, number]> = [];
    const notes: string[] = [];
    let currency: string | undefined;
    for (const listingId of promotion.listing_ids) {
      const resolved = findById(this.tierEvent, listingId);
      if (!resolved) throw new Error(`no listing ${listingId}`);
      const product = this.storefront.products.get(resolved)!;
      currency ??= product.currency;
      const fees = this.feesSum(resolved);
      const promoPrice = round2(product.price * (1 - promotion.discount_pct / 100));
      if (promoPrice <= fees) {
        throw new GuardrailViolation([`${resolved}: the windowed price $${promoPrice.toFixed(2)} is at or below the $${fees.toFixed(2)} of itemized pass-through fees — use a shallower discount`]);
      }
      const weekly = (this.tierPacing(resolved)?.recent_weekly_sales as number | null) ?? 0;
      marginImpact -= ((product.price * promotion.discount_pct) / 100) * (weekly / 7) * days;
      const unitCost = this.unitCost(resolved);
      if (unitCost !== null) {
        const before = marginPct(product.price, unitCost);
        const after = marginPct(promoPrice, unitCost);
        margins.push([before, after]);
        notes.push(`${resolved} margin: ${before}% → ${after}% (${after - before >= 0 ? '+' : ''}${(after - before).toFixed(1)} pts) for the window`);
      }
      items.push({ target: resolved, field: 'price', before: product.price, after: promoPrice });
    }
    const direction = promotion.discount_pct >= 0 ? 'off' : 'step up on';
    const change = this.ledger.stage({
      kind: 'promotion',
      summary: `${promotion.name} (${Math.round(Math.abs(promotion.discount_pct))}% ${direction} all-in prices, ${promotion.starts} to ${promotion.ends})`,
      items,
      actor: session.operator,
      actorKind: 'agent',
      currency,
      marginImpact: round2(marginImpact),
      marginBeforePct: margins.length === 1 ? margins[0]![0] : null,
      marginAfterPct: margins.length === 1 ? margins[0]![1] : null,
      guardrailNotes: notes.length ? notes : null,
    });
    this.promotionWindows.set(change.change_id, { starts: promotion.starts, ends: promotion.ends, discount_pct: promotion.discount_pct, name: promotion.name });
    return change;
  }

  async stageCampaign(session: MerchantSessionContext, campaign: CampaignDraft): Promise<StagedChange> {
    return stageCampaignDraft(this.ledger, this.campaigns, campaign, { actor: session.operator, currency: this.currency });
  }

  async getPendingChanges(): Promise<StagedChange[]> {
    return this.ledger.pending();
  }

  /** Two releases staged against the same balances can each pass at stage time and together
   *  exceed the buckets, so a release is re-checked at apply. */
  async applyChange(session: MerchantSessionContext, changeId: string): Promise<StagedChange> {
    const pending = this.ledger.pending().find((c) => c.change_id === changeId);
    if (pending?.kind === 'inventory_action') {
      for (const item of pending.items) {
        if (item.field !== 'on_sale_capacity') continue;
        const released = Number(item.after) - Number(item.before);
        const releasable = this.releasable(item.target);
        if (released > releasable) {
          throw new GuardrailViolation([`${item.target} now has only ${releasable} releasable seats (another release drained the holds since this was staged) — re-stage the release at the current balance`]);
        }
      }
    }
    const applied = this.ledger.apply(changeId, session.operator);
    this.applyToLiveState(applied);
    return applied;
  }

  async discardChange(session: MerchantSessionContext, changeId: string, actorKind: ActorKind): Promise<StagedChange> {
    const discarded = this.ledger.discard(changeId, session.operator, actorKind);
    this.promotionWindows.delete(changeId);
    return discarded;
  }

  private drainRelease(productId: string, quantity: number): void {
    let allocations = this.allocations.get(productId);
    if (!allocations) {
      allocations = {};
      this.allocations.set(productId, allocations);
    }
    let remaining = quantity;
    for (const bucket of RELEASABLE_BUCKETS) {
      const take = Math.min(Number(allocations[bucket] ?? 0), remaining);
      if (take) {
        allocations[bucket] = Number(allocations[bucket] ?? 0) - take;
        remaining -= take;
      }
      if (remaining === 0) break;
    }
  }

  private applyToLiveState(change: StagedChange): void {
    for (const item of change.items) {
      const product = this.storefront.products.get(item.target);
      if (!product) {
        if (change.kind === 'campaign') applyCampaignItem(this.campaigns, item);
        continue;
      }
      const row = this.stateRow(item.target);
      if (change.kind === 'price_update') {
        const fees = this.feesSum(item.target);
        product.price = Number(item.after);
        product.attributes.face_price_usd = (Number(item.after) - fees).toFixed(2);
        row.last_price_change = isoDate(new Date());
      } else if (change.kind === 'inventory_action' && item.field === 'on_sale_capacity') {
        const released = Number(item.after) - Number(item.before);
        if (released > 0) {
          this.storefront.engine.addCapacity(item.target, released);
          this.drainRelease(item.target, released);
        }
      } else if (change.kind === 'listing_update') {
        if (['title', 'short_description', 'long_description', 'category'].includes(item.field)) (product as unknown as Record<string, unknown>)[item.field] = item.after;
        else if (item.field === 'content_quality') row.content_quality = item.after;
        else product.attributes[item.field] = String(item.after);
      } else if (change.kind === 'promotion') {
        const window = this.promotionWindows.get(change.change_id) ?? {};
        let windows = this.promoWindows.get(item.target);
        if (!windows) {
          windows = [];
          this.promoWindows.set(item.target, windows);
        }
        windows.push({
          starts: window.starts,
          ends: window.ends,
          promo_price: Number(item.after),
          standing_price: item.before != null ? Number(item.before) : null,
          discount_pct: window.discount_pct,
          summary: change.summary,
          change_id: change.change_id,
        });
      }
    }
  }

  // ------------------------------------------------------------------
  // Merchant context
  // ------------------------------------------------------------------

  async getMerchantContext(session: MerchantSessionContext): Promise<Record<string, unknown> | null> {
    const counts = this.alertCounts();
    const latest = String(this.daily[this.daily.length - 1]!.date);
    const weekStart = isoDate(new Date(parseIsoDate(latest)!.getTime() - 6 * 86_400_000));
    const engine = this.storefront.engine;
    return {
      promoter: this.promoterName,
      box_office: this.storefront.storeName,
      operator: session.operator,
      current_period: `${weekStart}/${latest}`,
      events: [...this.events.entries()].map(([eventId, event]) => ({
        event_id: eventId,
        event_date: event.event_date,
        days_to_event: this.daysToEvent(eventId),
        sold_out: event.tiers.every((tier) => engine.remaining(tier.product_id) === 0),
      })),
      alerts: { under_pacing: counts.slow_movers, nearly_sold_out: counts.low_stock, fan_messages: counts.order_issues, pending_changes: counts.pending_changes },
    };
  }
}
