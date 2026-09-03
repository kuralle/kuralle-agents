// The travel example's MerchantBackend: the supplier fixtures in data/ (booking metrics, the
// occupancy calendar, campaigns, guest messages) overlaid on the MockTravel the storefront
// serves. A promotion is a date-window rate move that applies as a rate override; a price
// update moves the base nightly rate, which is the catalog price.

import { addDays, isoDate, parseIsoDate, round1, round2, utcToday } from '../../common/types.js';
import { findById, loadJson } from '../../demo/fixtures.js';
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
import { ChangeLedger } from '../../merchant/changes.js';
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
import { DATA_DIR, MockTravel, loadOccupancy, type OccupancyFixture, type OccupancyListing } from './mockTravel.js';

// Pacing thresholds: average midweek occupancy below the first reads as soft; weekly
// occupancy at or above the second reads as nearly sold out.
const SOFT_MIDWEEK_PCT = 55;
const NEARLY_SOLD_OUT_PCT = 93;
const DEFAULT_ROOMS = 12;
const MONEY_METRICS = new Set(['sales', 'revenue', 'average_order_value', 'aov', 'average_booking_value', 'adr', 'average_daily_rate', 'average_nightly_rate']);

type StateRow = { product_id: string; rooms: number; bookings_last_30d: number; status: string; content_quality: string; missing_attributes?: string[]; last_rate_change?: string };
type RateOverride = Record<string, unknown> & { starts?: string; ends?: string; nightly_rate: number; change_id?: string };

function marginNote(id: string, before: number, after: number, suffix = ''): string {
  const delta = after - before;
  return `${id} margin: ${before}% → ${after}% (${delta >= 0 ? '+' : ''}${delta.toFixed(1)} pts)${suffix}`;
}

export class MockTravelMerchant implements DemoMerchant {
  readonly config: MerchantAgentConfig;
  readonly ledger: ChangeLedger;
  readonly supplierName: string;
  readonly rateOverrides = new Map<string, RateOverride[]>();
  private readonly daily: DailyRows;
  private readonly currency: string;
  private readonly occupancyWindow: { from?: string; to?: string };
  private readonly occupancy = new Map<string, OccupancyListing>();
  private readonly todayFixture: OccupancyFixture['today'];
  private readonly campaigns: Map<string, Campaign>;
  private readonly issues: OrderIssue[];
  private readonly listingState = new Map<string, StateRow>();
  private readonly promotionWindows = new Map<string, Record<string, unknown>>();

  constructor(
    readonly storefront: MockTravel,
    config?: MerchantAgentConfig,
    dataDir: string = DATA_DIR,
  ) {
    this.config = config ?? merchantConfig({ brandName: storefront.storeName });
    this.ledger = new ChangeLedger(this.config);
    const metrics = loadJson(dataDir, 'merchant_metrics.json');
    this.daily = rebaseDaily(metrics.daily as DailyRows);
    this.currency = String(metrics.currency ?? 'USD');
    const occupancy = loadOccupancy(dataDir, storefront.today);
    this.supplierName = occupancy.supplier ?? 'ACME Travel supplier';
    this.occupancyWindow = occupancy.window ?? {};
    for (const row of occupancy.listings) this.occupancy.set(row.listing_id, { ...row });
    this.todayFixture = occupancy.today;
    this.campaigns = loadCampaigns(dataDir);
    this.issues = loadIssues(dataDir);
  }

  private stateRow(productId: string): StateRow {
    let row = this.listingState.get(productId);
    if (!row) {
      const occupancy = this.occupancy.get(productId);
      row = { product_id: productId, rooms: occupancy?.rooms ?? DEFAULT_ROOMS, bookings_last_30d: occupancy?.bookings_last_30d ?? 9, status: 'active', content_quality: 'good' };
      this.listingState.set(productId, row);
    }
    return row;
  }

  private listing(productId: string): Listing | null {
    const product = this.storefront.products.get(productId);
    if (!product) return null;
    const row = this.stateRow(productId);
    let status = row.status as Listing['status'];
    if (status === 'active' && !product.in_stock) status = 'out_of_stock';
    return {
      listing_id: product.product_id,
      title: product.title,
      status,
      price: product.price,
      currency: product.currency,
      stock: row.rooms,
      category: product.category,
      content_quality: row.content_quality as Listing['content_quality'],
      attributes: product.attributes,
      image_url: product.image_url,
      short_description: product.short_description,
      options: {},
      option_values: {},
    };
  }

  private portfolioIds(): string[] {
    return [...this.occupancy.keys()].filter((id) => this.storefront.products.has(id));
  }

  /** The supplier's portfolio (the occupancy fixture's stays), not the marketplace. */
  allListings(): Listing[] {
    return this.portfolioIds()
      .map((id) => this.listing(id))
      .filter((l): l is Listing => Boolean(l))
      .sort((a, b) => (a.category ?? '').localeCompare(b.category ?? '') || a.listing_id.localeCompare(b.listing_id));
  }

  // ------------------------------------------------------------------
  // Occupancy: the portfolio's date-bound view and the portal's reads of it
  // ------------------------------------------------------------------

  private static weekOverlaps(weekStart: Date, start: Date, end: Date): boolean {
    return weekStart <= end && addDays(weekStart, 6) >= start;
  }

  private overrideFor(listingId: string, weekStart: Date): RateOverride | null {
    const overrides = this.rateOverrides.get(listingId) ?? [];
    for (let i = overrides.length - 1; i >= 0; i -= 1) {
      const override = overrides[i]!;
      const starts = parseIsoDate(override.starts ?? '');
      const ends = parseIsoDate(override.ends ?? '');
      if (starts && ends && MockTravelMerchant.weekOverlaps(weekStart, starts, ends)) return override;
    }
    return null;
  }

  async getOccupancyCalendar(listingIds: string[], start: Date, end: Date): Promise<Array<Record<string, unknown>>> {
    const rows: Array<Record<string, unknown>> = [];
    for (const listingId of listingIds) {
      const occupancy = this.occupancy.get(listingId);
      const product = this.storefront.products.get(listingId);
      if (!occupancy || !product) continue;
      const weeks: Array<Record<string, unknown>> = [];
      for (const week of occupancy.weeks) {
        const weekStart = parseIsoDate(week.week_start);
        if (!weekStart || !MockTravelMerchant.weekOverlaps(weekStart, start, end)) continue;
        const override = this.overrideFor(listingId, weekStart);
        const entry: Record<string, unknown> = {
          week_start: week.week_start,
          nightly_rate: override ? override.nightly_rate : product.price,
          occupancy_pct: week.occupancy_pct,
          midweek_occupancy_pct: week.midweek_occupancy_pct,
          weekend_occupancy_pct: week.weekend_occupancy_pct,
          on_the_books_pace_pct: week.on_the_books_pace_pct,
        };
        if (override) entry.override = { starts: override.starts, ends: override.ends, nightly_rate: override.nightly_rate, change_id: override.change_id };
        weeks.push(entry);
      }
      rows.push({ listing_id: listingId, title: product.title, rooms: occupancy.rooms ?? DEFAULT_ROOMS, base_nightly_rate: product.price, currency: product.currency, weeks });
    }
    return rows;
  }

  /** Today's arrivals, departures, and new bookings for the portal home page. */
  todaySnapshot(): Record<string, unknown> | null {
    if (!this.todayFixture) return null;
    const block = (kind: string) => {
      const properties: string[] = [];
      let count = 0;
      for (const entry of this.todayFixture![kind] ?? []) {
        const product = this.storefront.products.get(entry.listing_id);
        if (!product) continue;
        count += Number(entry.count ?? 0);
        properties.push(product.title);
      }
      return { count, properties };
    };
    return { arrivals: block('arrivals'), departures: block('departures'), new_bookings: block('new_bookings') };
  }

  async occupancyOverview(): Promise<Record<string, unknown>> {
    const start = parseIsoDate(this.occupancyWindow.from ?? '') ?? utcToday();
    const end = parseIsoDate(this.occupancyWindow.to ?? '') ?? utcToday();
    return {
      window: { from: isoDate(start), to: isoDate(end) },
      properties: await this.getOccupancyCalendar(this.portfolioIds(), start, end),
      staged_windows: this.stagedPromotionWindows(),
    };
  }

  stagedPromotionWindows(): Array<Record<string, unknown>> {
    return stagedPromotionWindows(this.ledger, this.promotionWindows);
  }

  private occupancySummary(listingId: string): Record<string, unknown> | null {
    const weeks = this.occupancy.get(listingId)?.weeks;
    if (!weeks?.length) return null;
    const avg = (rows: typeof weeks, key: keyof (typeof weeks)[number]) => round1(rows.reduce((s, w) => s + Number(w[key]), 0) / rows.length);
    const from = parseIsoDate(this.occupancyWindow.from ?? '');
    const cutoff = from ? addDays(from, 30) : null;
    const paceWeeks = (cutoff ? weeks.filter((w) => (parseIsoDate(w.week_start) ?? cutoff) < cutoff) : weeks) || weeks;
    return {
      from: this.occupancyWindow.from,
      to: this.occupancyWindow.to,
      grain: 'week',
      average_occupancy_pct: avg(weeks, 'occupancy_pct'),
      average_midweek_occupancy_pct: avg(weeks, 'midweek_occupancy_pct'),
      average_weekend_occupancy_pct: avg(weeks, 'weekend_occupancy_pct'),
      average_on_the_books_pace_30d_pct: avg(paceWeeks.length ? paceWeeks : weeks, 'on_the_books_pace_pct'),
      soft_midweek_weeks: weeks.filter((w) => w.midweek_occupancy_pct < SOFT_MIDWEEK_PCT).map((w) => w.week_start),
    };
  }

  // ------------------------------------------------------------------
  // Performance
  // ------------------------------------------------------------------

  private alertCounts(): AlertCounts {
    return alertCounts(this.computeAlerts(), this.issues, this.ledger);
  }

  async getBusinessSnapshot(_session: MerchantSessionContext, period?: string): Promise<BusinessSnapshot> {
    return snapshotOf(this.daily, period, { salesKey: 'revenue', ordersKey: 'bookings', currency: this.currency, alerts: this.alertCounts() });
  }

  async queryMetrics(_session: MerchantSessionContext, metric: string, period: string | undefined, granularity: string, segment: string | undefined): Promise<MetricSeries> {
    const [current, , label] = metricWindow(this.daily, period ?? 'last_30_days');
    const cleaned = metric.trim().toLowerCase().replace(/ /g, '_');
    const segmentCleaned = (segment ?? '').trim().toLowerCase().replace(/ /g, '-') || undefined;
    const sum = (rows: DailyRows, key: string) => rows.reduce((s, r) => s + Number(r[key] ?? 0), 0);
    const valueFor = (rows: DailyRows): number => {
      const revenue = sum(rows, 'revenue');
      const bookings = sum(rows, 'bookings');
      const roomNights = sum(rows, 'room_nights');
      const traffic = sum(rows, 'traffic');
      if (segmentCleaned === 'lisbon' && (cleaned === 'sales' || cleaned === 'revenue')) return round2(sum(rows, 'lisbon_revenue'));
      if (cleaned === 'sales' || cleaned === 'revenue') return round2(revenue);
      if (cleaned === 'orders' || cleaned === 'bookings') return bookings;
      if (cleaned === 'room_nights') return roomNights;
      if (cleaned === 'traffic') return traffic;
      if (cleaned === 'conversion' || cleaned === 'conversion_rate') return traffic ? round2((bookings / traffic) * 100) : 0;
      if (['average_order_value', 'aov', 'average_booking_value'].includes(cleaned)) return bookings ? round2(revenue / bookings) : 0;
      if (['adr', 'average_daily_rate', 'average_nightly_rate'].includes(cleaned)) return roomNights ? round2(revenue / roomNights) : 0;
      return round2(revenue);
    };
    const points =
      granularity === 'week'
        ? Array.from({ length: Math.ceil(current.length / 7) }, (_, i) => ({ date: String(current[i * 7]!.date), value: valueFor(current.slice(i * 7, i * 7 + 7)) }))
        : current.map((row) => ({ date: String(row.date), value: valueFor([row]) }));
    return { metric: cleaned, unit: MONEY_METRICS.has(cleaned) ? this.currency : undefined, granularity: granularity === 'week' ? 'week' : 'day', period: label, segment: segmentCleaned, points };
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
    if (ids.length) {
      listings = ids.map((id) => this.listing(id)).filter((l): l is Listing => Boolean(l));
    } else if (isBrowse(query)) {
      listings = this.allListings();
    } else {
      // Search wide, then keep the portfolio: the storefront ranks flights and experiences
      // beside stays, so a limit applied first can drop every property.
      const products = await this.storefront.searchProducts({ sessionId: session.sessionId, userId: 'merchant-portal' }, query, undefined, this.storefront.products.size);
      listings = products
        .filter((p) => portfolio.has(p.product_id))
        .map((p) => this.listing(p.product_id))
        .filter((l): l is Listing => Boolean(l))
        .slice(0, Math.max(limit, 8));
    }
    return filterListings(listings, filters, limit, (id) => this.stateRow(id).bookings_last_30d);
  }

  async getListing(_session: MerchantSessionContext, listingId: string): Promise<ListingDetails | null> {
    const resolved = findById(this.storefront.products, listingId);
    const listing = resolved ? this.listing(resolved) : null;
    if (!resolved || !listing) return null;
    const product = this.storefront.products.get(resolved)!;
    const row = this.stateRow(resolved);
    return {
      ...listing,
      long_description: product.long_description,
      review_snippets: product.review_highlights,
      sales_last_30d: row.bookings_last_30d,
      missing_attributes: [...(row.missing_attributes ?? [])],
      variants: [],
    };
  }

  // ------------------------------------------------------------------
  // Inventory and order health
  // ------------------------------------------------------------------

  /** `slow_mover` is a stay pacing soft midweek over a coming window; `low_stock` is a stay
   *  nearly sold out. `stock` is the open room-nights in the flagged window. */
  private computeAlerts(): InventoryAlert[] {
    const alerts: InventoryAlert[] = [];
    for (const listingId of this.portfolioIds()) {
      const product = this.storefront.products.get(listingId)!;
      const weeks = this.occupancy.get(listingId)!.weeks;
      const row = this.stateRow(listingId);
      const rooms = row.rooms;
      const nightlyPace = row.bookings_last_30d / 30;
      const softWeeks = weeks.filter((w) => w.midweek_occupancy_pct < SOFT_MIDWEEK_PCT);
      if (softWeeks.length) {
        const avgMidweek = softWeeks.reduce((s, w) => s + w.midweek_occupancy_pct, 0) / softWeeks.length;
        const open = Math.round(rooms * 5 * softWeeks.length * (1 - avgMidweek / 100));
        alerts.push({ listing_id: listingId, title: product.title, kind: 'slow_mover', stock: open, threshold: rooms, days_of_cover: nightlyPace ? round1(open / nightlyPace) : null, sales_last_30d: row.bookings_last_30d });
        continue;
      }
      const tightWeeks = weeks.filter((w) => w.occupancy_pct >= NEARLY_SOLD_OUT_PCT);
      if (tightWeeks.length) {
        const peak = Math.max(...tightWeeks.map((w) => w.occupancy_pct));
        const open = Math.round(rooms * 7 * tightWeeks.length * (1 - peak / 100));
        alerts.push({ listing_id: listingId, title: product.title, kind: 'low_stock', stock: open, threshold: rooms, days_of_cover: nightlyPace ? round1(open / nightlyPace) : null, sales_last_30d: row.bookings_last_30d });
      }
    }
    alerts.sort((a, b) => Number(a.kind !== 'slow_mover') - Number(b.kind !== 'slow_mover') || a.stock - b.stock);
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

  private nightlyCost(listingId: string): number {
    return round2(this.storefront.products.get(listingId)!.price * 0.42);
  }

  async getPricingContext(_session: MerchantSessionContext, listingId: string): Promise<PricingContext | null> {
    const product = this.storefront.products.get(listingId);
    if (!product) return null;
    const row = this.stateRow(listingId);
    const unitCost = this.nightlyCost(listingId);
    const summary = this.occupancySummary(listingId);
    const pace = summary ? Number(summary.average_on_the_books_pace_30d_pct) : null;
    const demand = pace === null ? 'steady' : pace < 0 ? 'falling' : pace > 5 ? 'rising' : 'steady';
    return {
      listing_id: listingId,
      current_price: product.price,
      currency: product.currency,
      unit_cost: unitCost,
      margin_pct: marginPct(product.price, unitCost),
      min_price: round2(unitCost * 1.15),
      max_price: round2(product.price * 1.3),
      max_price_delta_pct: this.config.maxPriceDeltaPct,
      max_promotion_discount_pct: this.config.maxPromotionDiscountPct,
      demand_signal: demand,
      last_changed: row.last_rate_change ?? null,
      price_unit: 'per_night',
      occupancy_window: summary,
      active_rate_overrides: [...(this.rateOverrides.get(listingId) ?? [])],
    };
  }

  // ------------------------------------------------------------------
  // Staged writes
  // ------------------------------------------------------------------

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

  /** Base nightly-rate changes: the listing's standing price, not a date window. */
  async stagePriceUpdate(session: MerchantSessionContext, items: PriceUpdateItem[], note?: string): Promise<StagedChange> {
    const changeItems: ChangeItem[] = [];
    let marginImpact = 0;
    const margins: Array<[number, number]> = [];
    const notes: string[] = [];
    let currency: string | undefined;
    for (const item of items) {
      const resolved = findById(this.storefront.products, item.listing_id);
      if (!resolved) throw new Error(`no listing ${item.listing_id}`);
      const product = this.storefront.products.get(resolved)!;
      const before = product.price;
      currency ??= product.currency;
      const pace = this.stateRow(resolved).bookings_last_30d / 30;
      marginImpact += (item.new_price - before) * pace * 7;
      const cost = this.nightlyCost(resolved);
      const marginBefore = marginPct(before, cost);
      const marginAfter = marginPct(item.new_price, cost);
      margins.push([marginBefore, marginAfter]);
      notes.push(marginNote(resolved, marginBefore, marginAfter));
      changeItems.push({ target: resolved, field: 'price', before, after: item.new_price });
    }
    return this.ledger.stage({
      kind: 'price_update',
      summary: note ?? `Base nightly-rate update for ${items.length} listing(s)`,
      items: changeItems,
      actor: session.operator,
      actorKind: 'agent',
      currency,
      marginImpact: round2(marginImpact),
      marginBeforePct: margins.length === 1 ? margins[0]![0] : null,
      marginAfterPct: margins.length === 1 ? margins[0]![1] : null,
      guardrailNotes: margins.length > 1 ? notes : null,
    });
  }

  /** `restock` releases more rooms to the marketplace; pause/activate toggles bookability. */
  async stageInventoryAction(session: MerchantSessionContext, items: InventoryActionItem[], note?: string): Promise<StagedChange> {
    const changeItems: ChangeItem[] = [];
    for (const item of items) {
      const resolved = findById(this.storefront.products, item.listing_id);
      if (!resolved) throw new Error(`no listing ${item.listing_id}`);
      const row = this.stateRow(resolved);
      if (item.action === 'restock') {
        changeItems.push({ target: resolved, field: 'rooms', before: row.rooms, after: row.rooms + (item.quantity ?? 0) });
      } else {
        changeItems.push({ target: resolved, field: 'status', before: this.listing(resolved)?.status ?? null, after: item.action === 'pause' ? 'paused' : 'active' });
      }
    }
    return this.ledger.stage({ kind: 'inventory_action', summary: note ?? `Availability action for ${items.length} listing(s)`, items: changeItems, actor: session.operator, actorKind: 'agent' });
  }

  /** A nightly-rate move for a date window, recorded as an override when applied. */
  async stagePromotion(session: MerchantSessionContext, promotion: PromotionDraft): Promise<StagedChange> {
    const days = windowDays(promotion.starts, promotion.ends, 7);
    const nightShare = promotion.nights?.length ? promotion.nights.length / 7 : 1;
    const items: ChangeItem[] = [];
    let marginImpact = 0;
    const margins: Array<[number, number]> = [];
    const notes: string[] = [];
    let currency: string | undefined;
    for (const requestedId of promotion.listing_ids) {
      const listingId = findById(this.storefront.products, requestedId);
      if (!listingId) throw new Error(`no listing ${requestedId}`);
      const product = this.storefront.products.get(listingId)!;
      currency ??= product.currency;
      const pace = this.stateRow(listingId).bookings_last_30d / 30;
      marginImpact -= ((product.price * promotion.discount_pct) / 100) * pace * days * nightShare;
      const promoRate = round2(product.price * (1 - promotion.discount_pct / 100));
      if (promoRate > 0) {
        const cost = this.nightlyCost(listingId);
        const marginBefore = marginPct(product.price, cost);
        const marginAfter = marginPct(promoRate, cost);
        margins.push([marginBefore, marginAfter]);
        notes.push(marginNote(listingId, marginBefore, marginAfter, ' for the window'));
      }
      items.push({ target: listingId, field: 'nightly_rate', before: product.price, after: promoRate });
    }
    const direction = promotion.discount_pct >= 0 ? 'off' : 'increase on';
    const nightsNote = promotion.nights?.length ? `, ${promotion.nights.join('/')} nights` : '';
    const change = this.ledger.stage({
      kind: 'promotion',
      summary: `${promotion.name} (${Math.round(Math.abs(promotion.discount_pct))}% ${direction} nightly rates, ${promotion.starts} to ${promotion.ends}${nightsNote})`,
      items,
      actor: session.operator,
      actorKind: 'agent',
      currency,
      marginImpact: round2(marginImpact),
      marginBeforePct: margins.length === 1 ? margins[0]![0] : null,
      marginAfterPct: margins.length === 1 ? margins[0]![1] : null,
      guardrailNotes: margins.length > 1 ? notes : null,
    });
    this.promotionWindows.set(change.change_id, {
      starts: promotion.starts,
      ends: promotion.ends,
      discount_pct: promotion.discount_pct,
      name: promotion.name,
      nights: promotion.nights?.length ? [...promotion.nights] : null,
    });
    return change;
  }

  async stageCampaign(session: MerchantSessionContext, campaign: CampaignDraft): Promise<StagedChange> {
    return stageCampaignDraft(this.ledger, this.campaigns, campaign, { actor: session.operator, currency: this.currency });
  }

  async getPendingChanges(): Promise<StagedChange[]> {
    return this.ledger.pending();
  }

  async applyChange(session: MerchantSessionContext, changeId: string): Promise<StagedChange> {
    const applied = this.ledger.apply(changeId, session.operator);
    this.applyToLiveState(applied);
    return applied;
  }

  async discardChange(session: MerchantSessionContext, changeId: string, actorKind: ActorKind): Promise<StagedChange> {
    const discarded = this.ledger.discard(changeId, session.operator, actorKind);
    this.promotionWindows.delete(changeId);
    return discarded;
  }

  private applyToLiveState(change: StagedChange): void {
    for (const item of change.items) {
      const product = this.storefront.products.get(item.target);
      if (product && (change.kind === 'price_update' || change.kind === 'inventory_action' || change.kind === 'listing_update')) {
        const row = this.stateRow(item.target);
        if (change.kind === 'price_update') {
          product.price = Number(item.after);
          row.last_rate_change = isoDate(new Date());
        } else if (change.kind === 'inventory_action') {
          if (item.field === 'rooms') {
            row.rooms += Number(item.after) - Number(item.before ?? 0);
            product.in_stock = row.rooms > 0 && row.status !== 'paused';
          } else if (item.field === 'status') {
            row.status = item.after === 'paused' ? 'paused' : 'active';
            product.in_stock = item.after !== 'paused' && row.rooms > 0;
          }
        } else if (['title', 'short_description', 'long_description', 'category'].includes(item.field)) {
          (product as unknown as Record<string, unknown>)[item.field] = item.after;
        } else if (item.field === 'content_quality') {
          row.content_quality = String(item.after);
        } else {
          product.attributes[item.field] = String(item.after);
        }
      } else if (change.kind === 'promotion') {
        const window = this.promotionWindows.get(change.change_id) ?? {};
        const overrides = this.rateOverrides.get(item.target) ?? [];
        overrides.push({
          starts: window.starts as string | undefined,
          ends: window.ends as string | undefined,
          nights: window.nights,
          nightly_rate: Number(item.after),
          base_nightly_rate: item.before == null ? null : Number(item.before),
          discount_pct: window.discount_pct,
          summary: change.summary,
          change_id: change.change_id,
        });
        this.rateOverrides.set(item.target, overrides);
      } else if (change.kind === 'campaign') {
        applyCampaignItem(this.campaigns, item);
      }
    }
  }

  // ------------------------------------------------------------------
  // Merchant context
  // ------------------------------------------------------------------

  async getMerchantContext(session: MerchantSessionContext): Promise<Record<string, unknown> | null> {
    const counts = this.alertCounts();
    const latest = String(this.daily[this.daily.length - 1]!.date);
    const weekStart = isoDate(addDays(parseIsoDate(latest)!, -6));
    return {
      supplier: this.supplierName,
      marketplace: this.storefront.storeName,
      operator: session.operator,
      current_period: `${weekStart}/${latest}`,
      portfolio_listings: this.portfolioIds(),
      occupancy_window: this.occupancyWindow,
      alerts: { soft_pacing: counts.slow_movers, nearly_sold_out: counts.low_stock, guest_messages: counts.order_issues, pending_changes: counts.pending_changes },
    };
  }
}
