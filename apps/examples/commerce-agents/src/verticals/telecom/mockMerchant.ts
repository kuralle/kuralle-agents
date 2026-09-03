// The telecom example's MerchantBackend: the carrier fixtures in data/ (base metrics, per-plan
// subscriber series and cohorts, device inventory, campaigns, subscriber messages) overlaid on
// the MockTelecom the storefront serves. A service listing's stock is its count of active
// lines, which every price move states as its blast radius; a promotion applies as a promo
// window beside the standing price; a plan has no warehouse, so restocking one is refused.

import { isoDate, parseIsoDate, round1, round2 } from '../../common/types.js';
import { loadJson, refreshFamily } from '../../demo/fixtures.js';
import type { DemoMerchant } from '../../demo/host.js';
import {
  FAMILY_CONTENT_FIELDS,
  alertCounts,
  applyCampaignItem,
  familyPricingContext,
  filterListings,
  isBrowse,
  loadCampaigns,
  loadIssues,
  marginPct,
  metricWindow,
  namedIds,
  promotionTargets,
  rebaseDaily,
  rebaseWeeks,
  refuseOutsideRange,
  refuseSharedContent,
  shareContent,
  snapshotOf,
  stageCampaignDraft,
  stagedPromotionWindows,
  windowDays,
  type DailyRows,
} from '../../demo/merchantFixtures.js';
import { ChangeNotApplicable } from '../../merchant/backend.js';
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
import { hasOptions, type ProductDetails } from '../../shopping/types.js';
import { CONTRACT_MONTHS, DATA_DIR, MockTelecom, installmentOf } from './mockTelecom.js';

// A device with more days of cover than this at its trailing pace is a slow mover; a shrinking
// plan is flagged once its latest monthly churn reaches the second figure.
const SLOW_MOVER_DAYS_OF_COVER = 120;
const PLAN_CHURN_ALERT_PCT = 1.5;
const MONEY_METRICS = new Set(['sales', 'storefront_sales', 'revenue', 'service_revenue', 'average_order_value', 'aov', 'arpu']);

type Row = Record<string, unknown>;
type PlanRow = Row & { plan_id: string; subscribers: number; weeks: DailyRows };

function signed(value: number): string {
  return `${value >= 0 ? '+' : ''}${value.toFixed(1)}`;
}

export class MockTelecomMerchant implements DemoMerchant {
  readonly config: MerchantAgentConfig;
  readonly ledger: ChangeLedger;
  readonly carrierName: string;
  private readonly daily: DailyRows;
  private readonly currency: string;
  private readonly wholesale: Row;
  private readonly plans = new Map<string, PlanRow>();
  private readonly cohorts: Row[];
  private readonly inventory = new Map<string, Row>();
  private readonly serviceContent = new Map<string, Row>();
  private readonly campaigns: Map<string, Campaign>;
  private readonly issues: OrderIssue[];
  private readonly listingState = new Map<string, Row>();
  /** Applied promotions, as promo windows keyed by listing. */
  readonly promoWindows = new Map<string, Row[]>();
  /** Pending promotions' date windows, keyed by change id. */
  private readonly promotionWindows = new Map<string, Row>();

  constructor(
    readonly storefront: MockTelecom,
    config?: MerchantAgentConfig,
    dataDir: string = DATA_DIR,
  ) {
    this.config = config ?? merchantConfig({ brandName: storefront.storeName });
    this.ledger = new ChangeLedger(this.config);
    const metrics = loadJson(dataDir, 'merchant_metrics.json');
    this.daily = rebaseDaily(metrics.daily as DailyRows);
    this.currency = String(metrics.currency ?? 'USD');
    const subscribers = loadJson(dataDir, 'merchant_subscribers.json');
    this.carrierName = String(subscribers.carrier ?? 'ACME Mobile commercial operations');
    this.wholesale = (subscribers.wholesale as Row) ?? {};
    for (const row of subscribers.plans as PlanRow[]) this.plans.set(row.plan_id, { ...row, weeks: rebaseWeeks(row.weeks ?? []) });
    this.cohorts = [...((subscribers.cohorts as Row[]) ?? [])];
    const inventory = loadJson(dataDir, 'merchant_inventory.json');
    for (const row of inventory.items as Row[]) this.inventory.set(String(row.product_id), { ...row });
    for (const row of (inventory.service_content as Row[]) ?? []) this.serviceContent.set(String(row.product_id), { ...row });
    this.campaigns = loadCampaigns(dataDir);
    this.issues = loadIssues(dataDir);
  }

  // ------------------------------------------------------------------
  // Listings
  // ------------------------------------------------------------------

  private stateRow(productId: string): Row {
    let row = this.listingState.get(productId);
    if (!row) {
      const overlay = this.serviceContent.get(productId) ?? {};
      let quality = overlay.content_quality as string | undefined;
      let missing = [...((overlay.missing_attributes as string[]) ?? [])];
      const inventory = this.inventory.get(productId);
      if (inventory) {
        quality = quality ?? ((inventory.content_quality as string) ?? 'good');
        if (!missing.length) missing = [...((inventory.missing_attributes as string[]) ?? [])];
      }
      row = { product_id: productId, status: 'active', content_quality: quality ?? 'good', missing_attributes: missing };
      this.listingState.set(productId, row);
    }
    return row;
  }

  /** Devices carry warehouse stock; a service listing's stock is its count of active lines. */
  private stockFor(productId: string): number {
    const inventory = this.inventory.get(productId);
    if (inventory) return Number(inventory.stock);
    const plan = this.plans.get(productId);
    return plan ? Number(plan.subscribers) : 0;
  }

  private product(listingId: string): ProductDetails | null {
    return this.storefront.product(listingId);
  }

  private listing(productId: string): Listing | null {
    const product = this.product(productId);
    if (!product) return null;
    productId = product.product_id;
    const row = this.stateRow(productId);
    let status = (row.status as Listing['status']) ?? 'active';
    const variants = product.variants.map((v) => this.listing(v.product_id)).filter((v): v is Listing => Boolean(v));
    const stock = variants.length ? variants.reduce((sum, v) => sum + v.stock, 0) : this.stockFor(productId);
    const price = variants.length ? Math.min(...variants.map((v) => v.price)) : product.price;
    if (status === 'active' && !product.in_stock) status = 'out_of_stock';
    const attributes = { ...product.attributes };
    const plan = this.plans.get(productId);
    if (plan) attributes.active_lines = String(plan.subscribers);
    return {
      listing_id: productId,
      title: product.title,
      status,
      price,
      currency: product.currency,
      stock,
      category: product.category,
      content_quality: (row.content_quality as Listing['content_quality']) ?? 'good',
      attributes,
      image_url: product.image_url,
      short_description: product.short_description,
      options: product.options,
      option_values: product.option_values,
      variant_of: product.variant_of,
    };
  }

  allListings(): Listing[] {
    return [...this.storefront.products.keys()]
      .map((id) => this.listing(id))
      .filter((l): l is Listing => Boolean(l))
      .sort((a, b) => (a.category ?? '').localeCompare(b.category ?? '') || a.listing_id.localeCompare(b.listing_id));
  }

  // ------------------------------------------------------------------
  // Subscriber base: the per-plan series and the portal's reads of them
  // ------------------------------------------------------------------

  totalSubscribers(): number {
    return [...this.plans.values()].reduce((sum, plan) => sum + Number(plan.subscribers), 0);
  }

  private planMargin(plan: PlanRow): number | null {
    const latest = plan.weeks[plan.weeks.length - 1];
    const arpu = latest?.arpu;
    const wholesale = plan.wholesale_cost_per_line_usd;
    if (typeof arpu !== 'number' || typeof wholesale !== 'number') return null;
    return round2(arpu - wholesale);
  }

  /** Subscriber-base rows per known plan, from the fixture and the catalog. */
  planMixRows(planIds?: string[]): Row[] {
    const total = this.totalSubscribers();
    const rows: Row[] = [];
    for (const [planId, plan] of this.plans) {
      if (planIds && !planIds.includes(planId)) continue;
      const product = this.storefront.products.get(planId);
      if (!product) continue;
      const latest = plan.weeks[plan.weeks.length - 1] ?? {};
      rows.push({
        plan_id: planId,
        title: product.title,
        kind: plan.kind ?? 'mobile',
        price: product.price,
        currency: product.currency,
        subscribers: Number(plan.subscribers),
        share_pct: total ? round1((Number(plan.subscribers) / total) * 100) : 0,
        churn_rate_pct: latest.churn_rate_pct ?? null,
        arpu: latest.arpu ?? null,
        avg_usage_gb: plan.avg_usage_gb ?? null,
        wholesale_cost_per_line_usd: plan.wholesale_cost_per_line_usd ?? null,
        margin_per_line_usd: this.planMargin(plan),
        weeks: plan.weeks.map((w) => ({ ...w })),
      });
    }
    return rows;
  }

  baseOverview(): Row {
    return {
      total_subscribers: this.totalSubscribers(),
      plans: this.planMixRows(),
      cohorts: this.cohorts.map((c) => ({ ...c })),
      wholesale: { ...this.wholesale },
      staged_windows: this.stagedPromotionWindows(),
    };
  }

  /** Yesterday's base motion for the portal home page. */
  todaySnapshot(): Row | null {
    const latest = this.daily[this.daily.length - 1];
    if (!latest) return null;
    return {
      date: latest.date,
      gross_adds: latest.gross_adds,
      deacts: latest.deacts,
      net_adds: Number(latest.gross_adds) - Number(latest.deacts),
      port_ins: latest.port_ins,
    };
  }

  stagedPromotionWindows(): Row[] {
    return stagedPromotionWindows(this.ledger, this.promotionWindows);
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

  /** The plan a segment names, by id or title, with its weekly series. */
  private planForSegment(segment: string | undefined): [string, PlanRow] | null {
    if (!segment) return null;
    const cleaned = segment.trim().toLowerCase();
    for (const [planId, plan] of this.plans) {
      const title = (this.storefront.products.get(planId)?.title ?? '').toLowerCase();
      if ([planId.toLowerCase(), title, title.replace(/ /g, '-'), title.replace(/ /g, '_')].includes(cleaned)) return [planId, plan];
    }
    return null;
  }

  async queryMetrics(_session: MerchantSessionContext, metric: string, period: string | undefined, granularity: string, segment: string | undefined): Promise<MetricSeries> {
    const cleaned = metric.trim().toLowerCase().replace(/ /g, '_').replace(/-/g, '_');
    const segmentCleaned = (segment ?? '').trim() || undefined;

    const planMatch = this.planForSegment(segmentCleaned);
    if (planMatch && ['churn', 'churn_rate', 'arpu', 'subscribers'].includes(cleaned)) {
      const [planId, plan] = planMatch;
      const key = ({ churn: 'churn_rate_pct', churn_rate: 'churn_rate_pct', arpu: 'arpu', subscribers: 'subscribers' } as Record<string, string>)[cleaned]!;
      const weeks = plan.weeks;
      const unit = key === 'churn_rate_pct' ? '%' : key === 'arpu' ? this.currency : undefined;
      return {
        metric: key === 'churn_rate_pct' ? 'churn_rate' : cleaned,
        unit,
        granularity: 'week',
        period: weeks.length ? `${weeks[0]!.week_start}/${weeks[weeks.length - 1]!.week_start}` : undefined,
        segment: planId,
        points: weeks.map((week) => ({ date: String(week.week_start), value: Number(week[key]) })),
      };
    }

    const [current, , label] = metricWindow(this.daily, period ?? 'last_30_days');
    const prepaid = segmentCleaned?.toLowerCase() === 'prepaid';
    const n = (r: Row, k: string) => Number(r[k] ?? 0);
    const valueFor = (rows: DailyRows): number => {
      const sum = (k: string) => rows.reduce((s, r) => s + n(r, k), 0);
      const sales = sum('sales');
      const orders = sum('orders');
      const traffic = sum('traffic');
      const revenue = sum('revenue');
      const gross = sum(prepaid ? 'prepaid_gross_adds' : 'gross_adds');
      const deacts = sum('deacts');
      const closingBase = n(rows[rows.length - 1]!, 'subscribers');
      const avgBase = sum('subscribers') / rows.length;
      const days = rows.length;
      if (cleaned === 'sales' || cleaned === 'storefront_sales') return round2(sales);
      if (cleaned === 'orders') return orders;
      if (cleaned === 'traffic') return traffic;
      if (cleaned === 'conversion' || cleaned === 'conversion_rate') return traffic ? round2((orders / traffic) * 100) : 0;
      if (cleaned === 'average_order_value' || cleaned === 'aov') return orders ? round2(sales / orders) : 0;
      if (cleaned === 'revenue' || cleaned === 'service_revenue') return round2(revenue);
      if (['subscribers', 'base', 'active_lines'].includes(cleaned)) return closingBase;
      if (cleaned === 'gross_adds') return gross;
      if (cleaned === 'deacts' || cleaned === 'deactivations') return deacts;
      if (cleaned === 'net_adds') return gross - deacts;
      if (cleaned === 'port_ins' || cleaned === 'port_in') return sum('port_ins');
      if (cleaned === 'port_outs' || cleaned === 'port_out') return sum('port_outs');
      // Monthly-equivalent churn: the bucket's deacts scaled to 30 days, over the average base.
      if (cleaned === 'churn' || cleaned === 'churn_rate') return avgBase ? round2((((deacts / days) * 30) / avgBase) * 100) : 0;
      if (cleaned === 'arpu') return avgBase ? round2(((revenue / days) * 30) / avgBase) : 0;
      return round2(revenue);
    };
    const points =
      granularity === 'week'
        ? Array.from({ length: Math.ceil(current.length / 7) }, (_, i) => ({ date: String(current[i * 7]!.date), value: valueFor(current.slice(i * 7, i * 7 + 7)) }))
        : current.map((row) => ({ date: String(row.date), value: valueFor([row]) }));
    const metricName = ({ churn: 'churn_rate', deactivations: 'deacts' } as Record<string, string>)[cleaned] ?? cleaned;
    const unit = MONEY_METRICS.has(cleaned) ? this.currency : ['churn', 'churn_rate', 'conversion', 'conversion_rate'].includes(cleaned) ? '%' : undefined;
    return { metric: metricName, unit, granularity: granularity === 'week' ? 'week' : 'day', period: label, segment: prepaid ? 'prepaid' : segmentCleaned, points };
  }

  async getCampaignPerformance(_session: MerchantSessionContext, campaignId?: string): Promise<Campaign[]> {
    const campaigns = [...this.campaigns.values()];
    return campaignId ? campaigns.filter((c) => c.campaign_id === campaignId) : campaigns;
  }

  // ------------------------------------------------------------------
  // Catalog
  // ------------------------------------------------------------------

  async searchListings(session: MerchantSessionContext, query: string, filters: ListingFilters | undefined, limit: number): Promise<Listing[]> {
    let listings: Listing[];
    const ids = namedIds(query, [...this.storefront.products.keys(), ...this.storefront.variants.keys()]);
    if (ids.length) listings = ids.map((id) => this.listing(id)).filter((l): l is Listing => Boolean(l));
    else if (isBrowse(query)) listings = this.allListings();
    else {
      const products = await this.storefront.searchProducts({ sessionId: session.sessionId, userId: 'merchant-portal' }, query, undefined, Math.max(limit, 8));
      listings = products.map((p) => this.listing(p.product_id)).filter((l): l is Listing => Boolean(l));
    }
    return filterListings(listings, filters, limit, (id) => this.salesLast30d(id) ?? 0);
  }

  private salesLast30d(productId: string): number | null {
    const inventory = this.inventory.get(productId);
    return inventory ? Number(inventory.sales_last_30d) : null;
  }

  async getListing(_session: MerchantSessionContext, listingId: string): Promise<ListingDetails | null> {
    const product = this.product(listingId);
    if (!product) return null;
    const listing = this.listing(product.product_id);
    if (!listing) return null;
    const row = this.stateRow(product.product_id);
    const variants = product.variants.map((v) => this.listing(v.product_id)).filter((v): v is Listing => Boolean(v));
    const sales = variants.map((v) => this.salesLast30d(v.listing_id)).filter((s): s is number => s !== null);
    return {
      ...listing,
      long_description: product.long_description,
      review_snippets: product.review_highlights,
      sales_last_30d: variants.length ? (sales.length ? sales.reduce((a, b) => a + b, 0) : undefined) : (this.salesLast30d(product.product_id) ?? undefined),
      missing_attributes: [...((row.missing_attributes as string[]) ?? [])],
      variants,
    };
  }

  // ------------------------------------------------------------------
  // Inventory and order health
  // ------------------------------------------------------------------

  /** Devices alert on stock and days of cover; a plan whose base shrank and whose churn reached
   *  the alert rate is a slow_mover with its active lines as stock. */
  private computeAlerts(): InventoryAlert[] {
    const alerts: InventoryAlert[] = [];
    for (const [productId, row] of this.inventory) {
      const product = this.product(productId);
      if (!product || hasOptions(product)) continue;
      const stock = Number(row.stock);
      const threshold = Number(row.threshold);
      const sales = Number(row.sales_last_30d);
      const dailyPace = sales / 30;
      const daysOfCover = dailyPace ? round1(stock / dailyPace) : null;
      const visible = product.in_stock && this.stateRow(productId).status !== 'paused';
      if (stock <= threshold) {
        alerts.push({
          listing_id: productId,
          title: product.title,
          kind: 'low_stock',
          option_values: product.option_values,
          variant_of: product.variant_of,
          stock,
          threshold,
          days_of_cover: daysOfCover,
          sales_last_30d: sales,
          storefront_visible: visible,
        });
      } else if (daysOfCover !== null && daysOfCover > SLOW_MOVER_DAYS_OF_COVER) {
        alerts.push({ listing_id: productId, title: product.title, kind: 'slow_mover', stock, threshold, days_of_cover: daysOfCover, sales_last_30d: sales, storefront_visible: visible });
      }
    }
    for (const [planId, plan] of this.plans) {
      const product = this.storefront.products.get(planId);
      const weeks = plan.weeks;
      if (!product || weeks.length < 2) continue;
      const declined = Number(weeks[weeks.length - 1]!.subscribers) < Number(weeks[0]!.subscribers);
      const churn = Number(weeks[weeks.length - 1]!.churn_rate_pct);
      if (declined && churn >= PLAN_CHURN_ALERT_PCT) {
        alerts.push({
          listing_id: planId,
          title: product.title,
          kind: 'slow_mover',
          stock: Number(plan.subscribers),
          threshold: Number(weeks[0]!.subscribers),
          days_of_cover: null,
          sales_last_30d: null,
          storefront_visible: product.in_stock,
        });
      }
    }
    alerts.sort((a, b) => Number(a.kind !== 'low_stock') - Number(b.kind !== 'low_stock') || b.stock - a.stock);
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

  private unitCost(productId: string): number | null {
    const inventory = this.inventory.get(productId);
    if (inventory) return Number(inventory.unit_cost);
    const plan = this.plans.get(productId);
    return typeof plan?.wholesale_cost_per_line_usd === 'number' ? plan.wholesale_cost_per_line_usd : null;
  }

  async getPricingContext(_session: MerchantSessionContext, listingId: string): Promise<PricingContext | null> {
    const product = this.product(listingId);
    if (!product) return null;
    listingId = product.product_id;
    if (hasOptions(product)) {
      return familyPricingContext(
        product,
        product.variants.map((v) => this.devicePricingContext(v)),
        this.config,
      );
    }
    const row = this.stateRow(listingId);
    const unitCost = this.unitCost(listingId);
    const margin = unitCost !== null ? marginPct(product.price, unitCost) : null;
    const plan = this.plans.get(listingId);
    if (plan) {
      const weeks = plan.weeks;
      const latest = weeks[weeks.length - 1] ?? {};
      let demand: PricingContext['demand_signal'] = 'steady';
      if (weeks.length >= 5) {
        const recentDelta = Number(weeks[weeks.length - 1]!.subscribers) - Number(weeks[weeks.length - 5]!.subscribers);
        demand = recentDelta < 0 ? 'falling' : recentDelta > 40 ? 'rising' : 'steady';
      }
      const total = this.totalSubscribers();
      return {
        listing_id: listingId,
        current_price: product.price,
        currency: product.currency,
        unit_cost: unitCost,
        margin_pct: margin,
        min_price: unitCost ? round2(unitCost * 1.15) : null,
        max_price: round2(product.price * 1.2),
        max_price_delta_pct: this.config.maxPriceDeltaPct,
        max_promotion_discount_pct: this.config.maxPromotionDiscountPct,
        demand_signal: demand,
        last_changed: (row.last_price_change as string | undefined) ?? null,
        price_unit: 'per_month',
        active_subscribers: Number(plan.subscribers),
        plan_mix_share_pct: total ? round1((Number(plan.subscribers) / total) * 100) : null,
        arpu: latest.arpu ?? null,
        avg_usage_gb: plan.avg_usage_gb ?? null,
        wholesale_cost_per_line_usd: plan.wholesale_cost_per_line_usd ?? null,
        margin_per_line_usd: this.planMargin(plan),
        active_promotions: [...(this.promoWindows.get(listingId) ?? [])],
      };
    }
    return this.devicePricingContext(product);
  }

  private devicePricingContext(product: ProductDetails): PricingContext {
    const listingId = product.product_id;
    const row = this.stateRow(listingId);
    const unitCost = this.unitCost(listingId);
    const sales = this.salesLast30d(listingId);
    const demand = sales !== null && sales >= 80 ? 'rising' : sales !== null && sales <= 25 ? 'falling' : 'steady';
    return {
      listing_id: listingId,
      current_price: product.price,
      currency: product.currency,
      unit_cost: unitCost,
      margin_pct: unitCost !== null ? marginPct(product.price, unitCost) : null,
      min_price: unitCost !== null ? round2(unitCost * 1.1) : null,
      max_price: round2(product.price * 1.2),
      max_price_delta_pct: this.config.maxPriceDeltaPct,
      max_promotion_discount_pct: this.config.maxPromotionDiscountPct,
      demand_signal: demand,
      last_changed: (row.last_price_change as string | undefined) ?? null,
      option_values: product.option_values,
    };
  }

  // ------------------------------------------------------------------
  // Staged writes
  // ------------------------------------------------------------------

  private blastRadiusNote(productId: string): string | null {
    const plan = this.plans.get(productId);
    const product = this.product(productId);
    if (!plan || !product) return null;
    return `${productId} affects ${Number(plan.subscribers).toLocaleString('en-US')} active lines on ${product.title}; every one sees the new price at their next bill cycle`;
  }

  async stageListingUpdate(session: MerchantSessionContext, listingId: string, fields: Record<string, unknown>, note?: string): Promise<StagedChange> {
    const listing = await this.getListing(session, listingId);
    if (!listing) throw new Error(`no listing ${listingId}`);
    refuseSharedContent(listing, fields);
    const items: ChangeItem[] = Object.entries(fields).map(([name, value]) => ({
      target: listing.listing_id,
      field: name,
      before: (listing as unknown as Row)[name] ?? listing.attributes[name] ?? null,
      after: value,
    }));
    return this.ledger.stage({ kind: 'listing_update', summary: note ?? `Update listing content on ${listing.listing_id}`, items, actor: session.operator, actorKind: 'agent' });
  }

  /** Standing price changes; a service's notes state the lines it touches and its margin impact
   *  is the monthly revenue delta across them. */
  async stagePriceUpdate(session: MerchantSessionContext, items: PriceUpdateItem[], note?: string): Promise<StagedChange> {
    const changeItems: ChangeItem[] = [];
    let marginImpact = 0;
    const margins: Array<[number, number]> = [];
    const notes: string[] = [];
    let currency: string | undefined;
    for (const item of items) {
      const product = this.product(item.listing_id);
      if (!product) throw new Error(`no listing ${item.listing_id}`);
      if (hasOptions(product)) throw new Error(`${product.product_id} is priced per variant`);
      const resolved = product.product_id;
      const context = await this.getPricingContext(session, resolved);
      if (context) refuseOutsideRange(resolved, item.new_price, context);
      const before = product.price;
      currency ??= product.currency;
      const plan = this.plans.get(resolved);
      const unitCost = this.unitCost(resolved);
      if (plan) {
        marginImpact += (item.new_price - before) * Number(plan.subscribers);
        const radius = this.blastRadiusNote(resolved);
        if (radius) notes.push(radius);
      } else {
        marginImpact += ((item.new_price - before) * (this.salesLast30d(resolved) ?? 0)) / 30 * 7;
      }
      if (unitCost !== null) {
        const marginBefore = marginPct(before, unitCost);
        const marginAfter = marginPct(item.new_price, unitCost);
        margins.push([marginBefore, marginAfter]);
        notes.push(`${resolved} margin: ${marginBefore}% → ${marginAfter}% (${signed(marginAfter - marginBefore)} pts)`);
      }
      changeItems.push({ target: resolved, field: 'price', before, after: item.new_price });
    }
    return this.ledger.stage({
      kind: 'price_update',
      summary: note ?? `Price update for ${items.length} listing(s)`,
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

  /** Restocks apply to devices; a service has no warehouse and is refused. */
  async stageInventoryAction(session: MerchantSessionContext, items: InventoryActionItem[], note?: string): Promise<StagedChange> {
    const changeItems: ChangeItem[] = [];
    for (const item of items) {
      const product = this.product(item.listing_id);
      if (!product) throw new Error(`no listing ${item.listing_id}`);
      const resolved = product.product_id;
      let current: unknown;
      let after: unknown;
      let field: string;
      if (item.action === 'restock') {
        if (hasOptions(product)) throw new Error(`${resolved} is restocked per variant`);
        const inventory = this.inventory.get(resolved);
        if (!inventory) {
          throw new ChangeNotApplicable(
            `${product.title} is a service, not stocked hardware — ACME Mobile holds no inventory for it. Pause or activate its availability, or use the pricing tools instead.`,
          );
        }
        current = Number(inventory.stock);
        after = Number(current) + (item.quantity ?? 0);
        field = 'stock';
      } else {
        after = item.action === 'pause' ? 'paused' : 'active';
        field = 'status';
        current = this.listing(resolved)?.status ?? null;
      }
      changeItems.push({ target: resolved, field, before: current, after });
    }
    return this.ledger.stage({ kind: 'inventory_action', summary: note ?? `Availability action for ${items.length} listing(s)`, items: changeItems, actor: session.operator, actorKind: 'agent' });
  }

  /** A promotional price for a date window, recorded as a window when applied; the standing
   *  price does not move and `nights` is ignored. */
  async stagePromotion(session: MerchantSessionContext, promotion: PromotionDraft): Promise<StagedChange> {
    const days = windowDays(promotion.starts, promotion.ends, 30);
    const items: ChangeItem[] = [];
    let marginImpact = 0;
    const margins: Array<[number, number]> = [];
    const notes: string[] = [];
    let currency: string | undefined;
    const requested = promotion.listing_ids.map((id) => [id, this.product(id)] as const);
    const missing = requested.find(([, found]) => !found);
    if (missing) throw new Error(`no listing ${missing[0]}`);
    for (const product of promotionTargets(requested.map(([, p]) => p!))) {
      const resolved = product.product_id;
      currency ??= product.currency;
      const discountValue = (product.price * promotion.discount_pct) / 100;
      const promoPrice = round2(product.price * (1 - promotion.discount_pct / 100));
      const plan = this.plans.get(resolved);
      if (plan) {
        marginImpact -= (discountValue * Number(plan.subscribers) * days) / 30;
        const radius = this.blastRadiusNote(resolved);
        if (radius) notes.push(radius);
      } else {
        marginImpact -= ((discountValue * (this.salesLast30d(resolved) ?? 0)) / 30) * days;
      }
      const unitCost = this.unitCost(resolved);
      if (unitCost !== null && promoPrice > 0) {
        const marginBefore = marginPct(product.price, unitCost);
        const marginAfter = marginPct(promoPrice, unitCost);
        margins.push([marginBefore, marginAfter]);
        notes.push(`${resolved} margin: ${marginBefore}% → ${marginAfter}% (${signed(marginAfter - marginBefore)} pts) for the window`);
      }
      items.push({ target: resolved, field: 'price', before: product.price, after: promoPrice });
    }
    const direction = promotion.discount_pct >= 0 ? 'off' : 'increase on';
    const change = this.ledger.stage({
      kind: 'promotion',
      summary: `${promotion.name} (${Math.round(Math.abs(promotion.discount_pct))}% ${direction} the monthly price, ${promotion.starts} to ${promotion.ends})`,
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

  /** A plan price change moves the storefront price AND the demo account's derived bill. */
  private applyToLiveState(change: StagedChange): void {
    for (const item of change.items) {
      const product = this.product(item.target);
      if (product && (change.kind === 'price_update' || change.kind === 'inventory_action' || change.kind === 'listing_update')) {
        const row = this.stateRow(item.target);
        const family = product.variant_of ? this.product(product.variant_of) : null;
        if (change.kind === 'price_update') {
          product.price = Number(item.after);
          row.last_price_change = isoDate(new Date());
          if ('monthly_installment' in product.attributes) {
            product.attributes.monthly_installment = `${installmentOf(product.price).toFixed(2)} for ${CONTRACT_MONTHS} months`;
          }
        } else if (change.kind === 'inventory_action') {
          if (item.field === 'stock') {
            const inventory = this.inventory.get(item.target);
            let stock = Number(item.after);
            if (inventory) {
              inventory.stock = Number(inventory.stock) + (Number(item.after) - Number(item.before ?? 0));
              stock = Number(inventory.stock);
            }
            product.in_stock = stock > 0 && row.status !== 'paused';
          } else if (item.field === 'status') {
            row.status = item.after === 'paused' ? 'paused' : 'active';
            for (const variant of product.variants.length ? product.variants : [product]) {
              if (hasOptions(product)) this.stateRow(variant.product_id).status = item.after === 'paused' ? 'paused' : 'active';
              const stocked = this.inventory.get(variant.product_id);
              const hasStock = !stocked || Number(stocked.stock ?? 0) > 0;
              variant.in_stock = item.after !== 'paused' && hasStock;
            }
          }
        }
        refreshFamily(family ?? product);
        if (change.kind === 'listing_update') {
          if (FAMILY_CONTENT_FIELDS.has(item.field)) shareContent(product, item.field, item.after);
          else if (item.field === 'content_quality') row.content_quality = item.after;
          else {
            product.attributes[item.field] = String(item.after);
            row.missing_attributes = ((row.missing_attributes as string[]) ?? []).filter((f) => f !== item.field);
          }
          if (row.content_quality === 'needs_work' && (item.field === 'short_description' || item.field === 'long_description')) row.content_quality = 'good';
        }
      } else if (change.kind === 'promotion') {
        const window = this.promotionWindows.get(change.change_id) ?? {};
        const windows = this.promoWindows.get(item.target) ?? [];
        windows.push({
          starts: window.starts,
          ends: window.ends,
          promo_price: Number(item.after),
          standing_price: item.before != null ? Number(item.before) : null,
          discount_pct: window.discount_pct,
          summary: change.summary,
          change_id: change.change_id,
        });
        this.promoWindows.set(item.target, windows);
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
    const weekStart = isoDate(new Date(parseIsoDate(latest)!.getTime() - 6 * 86_400_000));
    return {
      carrier: this.carrierName,
      storefront: this.storefront.storeName,
      operator: session.operator,
      current_period: `${weekStart}/${latest}`,
      subscribers_total: this.totalSubscribers(),
      plan_listings: [...this.plans.keys()].sort(),
      cohorts: this.cohorts.map((c) => ({ cohort_id: c.cohort_id, label: c.label, size: c.size })),
      alerts: { device_low_stock: counts.low_stock, underselling: counts.slow_movers, subscriber_messages: counts.order_issues, pending_changes: counts.pending_changes },
    };
  }
}
