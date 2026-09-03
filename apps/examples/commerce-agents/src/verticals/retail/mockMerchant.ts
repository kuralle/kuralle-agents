// The retail example's MerchantBackend: the merchant fixtures in data/ overlaid on the
// MockRetail the storefront serves, applied changes written back to that catalog, and a
// read-only SQLite view of the same state for the analysis delegate.

import { Database } from 'bun:sqlite';
import { isoDate, parseIsoDate, round2 } from '../../common/types.js';
import { loadJson, refreshFamily } from '../../demo/fixtures.js';
import type { DemoMerchant } from '../../demo/host.js';
import {
  FAMILY_CONTENT_FIELDS,
  alertCounts,
  applyCampaignItem,
  changePct,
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
  refuseOutsideRange,
  refuseSharedContent,
  shareContent,
  snapshotOf,
  stageCampaignDraft,
  type DailyRows,
} from '../../demo/merchantFixtures.js';
import { ChangeLedger } from '../../merchant/changes.js';
import { checkAnalysisSql } from '../../merchant/analysis.js';
import { merchantConfig, type MerchantAgentConfig } from '../../merchant/config.js';
import type {
  ActorKind,
  AlertCounts,
  AnalysisTable,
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
import { DATA_DIR, DELIVERY_ATTRIBUTE, LOW_STOCK_ATTRIBUTE, MockRetail } from './mockRetail.js';

type InventoryRow = Record<string, unknown> & { product_id: string };

export class MockRetailMerchant implements DemoMerchant {
  readonly config: MerchantAgentConfig;
  readonly ledger: ChangeLedger;
  readonly merchantId: string;
  private readonly daily: DailyRows;
  private readonly currency: string;
  private readonly defaultStock: number;
  private readonly defaultThreshold: number;
  private readonly inventory = new Map<string, InventoryRow>();
  private readonly campaigns: Map<string, Campaign>;
  private readonly issues: OrderIssue[];

  static readonly ANALYSIS_SCHEMA_NOTES =
    'daily_metrics(date, sales, orders, traffic, kids_room_sales) — one row per day, 90 days ending yesterday. ' +
    'listings(listing_id, title, category, status, price, stock, content_quality, sales_last_30d, return_rate_pct, unit_cost). ' +
    'campaigns(campaign_id, name, status, channel, budget, spend, revenue, starts, ends). ' +
    'SQLite dialect; single SELECT statements only.';

  constructor(
    readonly storefront: MockRetail,
    config?: MerchantAgentConfig,
    dataDir: string = DATA_DIR,
    merchantId = 'acme-retail',
  ) {
    this.config = config ?? merchantConfig({ brandName: storefront.storeName });
    this.ledger = new ChangeLedger(this.config);
    this.merchantId = merchantId;
    const metrics = loadJson(dataDir, 'merchant_metrics.json');
    this.daily = rebaseDaily(metrics.daily as DailyRows);
    this.currency = String(metrics.currency ?? 'USD');
    const inventory = loadJson(dataDir, 'merchant_inventory.json');
    this.defaultStock = Number(inventory.default_stock ?? 40);
    this.defaultThreshold = Number(inventory.default_threshold ?? 8);
    for (const row of inventory.inventory as InventoryRow[]) this.inventory.set(row.product_id, { ...row });
    this.assertStorefrontConsistency();
    this.campaigns = loadCampaigns(dataDir);
    this.issues = loadIssues(dataDir);
  }

  /** The catalog's in_stock flags and the inventory overlay describe one stock. */
  private assertStorefrontConsistency(): void {
    const records = [...this.storefront.products.values(), ...this.storefront.variants.values()];
    for (const product of records) {
      if (hasOptions(product)) continue;
      const row: Partial<InventoryRow> = this.inventory.get(product.product_id) ?? {};
      const stock = Number(row.stock ?? this.defaultStock);
      const status = (row.status as string | undefined) ?? (stock === 0 ? 'out_of_stock' : 'active');
      const sellable = status === 'active' && stock > 0;
      if (product.in_stock !== sellable) {
        throw new Error(`fixture mismatch on ${product.product_id}: catalog in_stock=${product.in_stock} but merchant overlay has status=${status}, stock=${stock}`);
      }
    }
  }

  private product(listingId: string): ProductDetails | null {
    return this.storefront.product(listingId);
  }

  /** The inventory row for a plain listing or a variant, defaulted on first touch. */
  private stateRow(productId: string): InventoryRow {
    const product = this.product(productId);
    const key = product?.product_id ?? productId;
    let row = this.inventory.get(key);
    if (!row) {
      const plain = product !== null && !hasOptions(product);
      row = {
        product_id: key,
        stock: plain ? this.defaultStock : 0,
        threshold: this.defaultThreshold,
        sales_last_30d: plain ? 8 : null,
        unit_cost: plain && product ? round2(product.price * 0.55) : null,
      };
      this.inventory.set(key, row);
    }
    return row;
  }

  private sales30d(product: ProductDetails): number | null {
    const rows = product.variants.length ? product.variants.map((v) => this.stateRow(v.product_id)) : [this.stateRow(product.product_id)];
    const sales = rows.map((r) => r.sales_last_30d).filter((s): s is number => typeof s === 'number');
    return sales.length ? sales.reduce((a, b) => a + b, 0) : null;
  }

  private listing(productId: string): Listing | null {
    const product = this.product(productId);
    if (!product) return null;
    const row = this.stateRow(product.product_id);
    let stock: number;
    let status: Listing['status'];
    let price: number;
    if (hasOptions(product)) {
      const variants = product.variants.map((v) => this.listing(v.product_id)).filter((v): v is Listing => Boolean(v));
      stock = variants.reduce((sum, v) => sum + v.stock, 0);
      const active = variants.some((v) => v.status === 'active');
      status = (row.status as Listing['status'] | undefined) ?? (active ? 'active' : 'out_of_stock');
      price = variants.length ? Math.min(...variants.map((v) => v.price)) : product.price;
    } else {
      stock = Number(row.stock ?? this.defaultStock);
      status = (row.status as Listing['status'] | undefined) ?? (stock === 0 ? 'out_of_stock' : 'active');
      price = product.price;
    }
    const attributes = { ...product.attributes };
    delete attributes[DELIVERY_ATTRIBUTE];
    return {
      listing_id: product.product_id,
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
  // Home-page reads for the portal
  // ------------------------------------------------------------------

  kpiTrends(days = 7, periodsBack = 0): Record<string, Array<{ date: string; value: number }>> {
    const end = Math.max(0, this.daily.length - days * periodsBack);
    const rows = this.daily.slice(Math.max(0, end - days), end);
    const n = (r: Record<string, unknown>, k: string) => Number(r[k] ?? 0);
    return {
      sales: rows.map((r) => ({ date: String(r.date), value: round2(n(r, 'sales')) })),
      orders: rows.map((r) => ({ date: String(r.date), value: n(r, 'orders') })),
      conversion: rows.map((r) => ({ date: String(r.date), value: n(r, 'traffic') ? round2((n(r, 'orders') / n(r, 'traffic')) * 100) : 0 })),
      average_order_value: rows.map((r) => ({ date: String(r.date), value: n(r, 'orders') ? round2(n(r, 'sales') / n(r, 'orders')) : 0 })),
    };
  }

  homeInsights(limit = 3): Array<Record<string, unknown>> {
    const insights: Array<Record<string, unknown>> = [];
    let worst: { product: ProductDetails; rate: number; row: InventoryRow } | null = null;
    for (const [productId, row] of this.inventory) {
      const rate = row.return_rate_pct;
      const product = this.storefront.products.get(productId);
      if (typeof rate !== 'number' || !product) continue;
      if (!worst || rate > worst.rate) worst = { product, rate, row };
    }
    if (worst) {
      const sold = worst.row.sales_last_30d;
      const pace = sold ? ` on ${sold} sales in 30 days` : '';
      insights.push({
        insight_id: `return-rate-${worst.product.product_id}`,
        kind: 'returns',
        headline: `Returns on ${worst.product.title} are running at ${Math.round(worst.rate)}%`,
        detail: `${Math.round(worst.rate)}% of units come back${pace}; worth a look at the listing content before restocking.`,
        prompt: `Returns on ${worst.product.title} (${worst.product.product_id}) are at ${Math.round(worst.rate)}%. What's the likely cause and what would you change?`,
      });
    }
    if (this.daily.length >= 14) {
      const kids = (rows: DailyRows) => rows.reduce((sum, r) => sum + Number(r.kids_room_sales ?? 0), 0);
      const current = kids(this.daily.slice(-7));
      const prior = kids(this.daily.slice(-14, -7));
      const change = changePct(current, prior);
      if (change !== null && Math.abs(change) >= 5) {
        const direction = change >= 0 ? 'up' : 'down';
        insights.push({
          insight_id: 'segment-trend-kids-room',
          kind: 'trend',
          headline: `Kids' room sales are ${direction} ${Math.round(Math.abs(change))}% week-over-week`,
          detail: `$${Math.round(current).toLocaleString('en-US')} this week vs $${Math.round(prior).toLocaleString('en-US')} last week for the kids-room segment.`,
          prompt: `Kids' room sales are ${direction} ${Math.round(Math.abs(change))}% week-over-week. What's driving it, and is anything at risk of stocking out?`,
        });
      }
    }
    const active = [...this.campaigns.values()].filter((c) => c.status === 'active' && c.spend && c.revenue != null);
    if (active.length >= 2) {
      const ranked = [...active].sort((a, b) => b.revenue! / b.spend! - a.revenue! / a.spend!);
      const best = ranked[0]!;
      const worstCampaign = ranked[ranked.length - 1]!;
      const bestRoas = best.revenue! / best.spend!;
      const worstRoas = worstCampaign.revenue! / worstCampaign.spend!;
      if (worstRoas > 0 && bestRoas / worstRoas >= 1.5) {
        insights.push({
          insight_id: `campaign-spread-${best.campaign_id}`,
          kind: 'campaign',
          headline: 'Your active campaigns are earning very different returns',
          detail: `${best.name} returns $${bestRoas.toFixed(2)} per $1 spent; ${worstCampaign.name} returns $${worstRoas.toFixed(2)}.`,
          prompt: `${best.name} is returning $${bestRoas.toFixed(2)} per $1 vs $${worstRoas.toFixed(2)} for ${worstCampaign.name}. Should budget move between them?`,
        });
      }
    }
    return insights.slice(0, limit);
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

  async queryMetrics(_session: MerchantSessionContext, metric: string, period: string | undefined, granularity: string, segment: string | undefined): Promise<MetricSeries> {
    const [current, , label] = metricWindow(this.daily, period ?? 'last_30_days');
    const cleaned = metric.trim().toLowerCase().replace(/ /g, '_');
    const segmentCleaned = (segment ?? '').trim().toLowerCase().replace(/ /g, '-') || undefined;
    const n = (r: Record<string, unknown>, k: string) => Number(r[k] ?? 0);
    const valueFor = (rows: DailyRows): number => {
      const sales = rows.reduce((s, r) => s + n(r, 'sales'), 0);
      const orders = rows.reduce((s, r) => s + n(r, 'orders'), 0);
      const traffic = rows.reduce((s, r) => s + n(r, 'traffic'), 0);
      if ((segmentCleaned === 'kids-room' || segmentCleaned === 'kids_room') && (cleaned === 'sales' || cleaned === 'revenue')) {
        return round2(rows.reduce((s, r) => s + n(r, 'kids_room_sales'), 0));
      }
      if (cleaned === 'sales' || cleaned === 'revenue') return round2(sales);
      if (cleaned === 'orders') return orders;
      if (cleaned === 'traffic') return traffic;
      if (cleaned === 'conversion' || cleaned === 'conversion_rate') return traffic ? round2((orders / traffic) * 100) : 0;
      if (cleaned === 'average_order_value' || cleaned === 'aov') return orders ? round2(sales / orders) : 0;
      return round2(sales);
    };
    const points =
      granularity === 'week'
        ? Array.from({ length: Math.ceil(current.length / 7) }, (_, i) => ({ date: String(current[i * 7]!.date), value: valueFor(current.slice(i * 7, i * 7 + 7)) }))
        : current.map((row) => ({ date: String(row.date), value: valueFor([row]) }));
    const unit = ['sales', 'revenue', 'average_order_value', 'aov'].includes(cleaned) ? this.currency : undefined;
    return { metric: cleaned, unit, granularity: granularity === 'week' ? 'week' : 'day', period: label, segment: segmentCleaned, points };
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
    if (ids.length) {
      listings = ids.map((id) => this.listing(id)).filter((l): l is Listing => Boolean(l));
    } else if (isBrowse(query)) {
      listings = [...this.storefront.products.keys()].map((id) => this.listing(id)).filter((l): l is Listing => Boolean(l));
    } else {
      const products = await this.storefront.searchProducts({ sessionId: session.sessionId, userId: 'merchant-portal' }, query, undefined, Math.max(limit, 8));
      listings = products.map((p) => this.listing(p.product_id)).filter((l): l is Listing => Boolean(l));
    }
    return filterListings(listings, filters, limit, (id) => Number(this.stateRow(id).sales_last_30d ?? 0));
  }

  async getListing(_session: MerchantSessionContext, listingId: string): Promise<ListingDetails | null> {
    const product = this.product(listingId);
    const listing = product ? this.listing(listingId) : null;
    if (!product || !listing) return null;
    const row = this.stateRow(product.product_id);
    return {
      ...listing,
      long_description: product.long_description,
      review_snippets: product.review_highlights,
      sales_last_30d: this.sales30d(product) ?? undefined,
      return_rate_pct: typeof row.return_rate_pct === 'number' ? row.return_rate_pct : undefined,
      missing_attributes: [...((row.missing_attributes as string[] | undefined) ?? [])],
      variants: product.variants.map((v) => this.listing(v.product_id)).filter((v): v is Listing => Boolean(v)),
    };
  }

  // ------------------------------------------------------------------
  // Inventory and order health
  // ------------------------------------------------------------------

  private computeAlerts(): InventoryAlert[] {
    const alerts: InventoryAlert[] = [];
    for (const [productId, row] of this.inventory) {
      const product = this.product(productId);
      if (!product || hasOptions(product)) continue;
      const stock = Number(row.stock ?? this.defaultStock);
      const threshold = Number(row.threshold ?? this.defaultThreshold);
      const sales30d = typeof row.sales_last_30d === 'number' ? row.sales_last_30d : null;
      const dailyPace = (sales30d ?? 0) / 30;
      const listing = this.listing(productId);
      const visible = listing !== null && listing.status === 'active' && stock > 0;
      const base = {
        listing_id: productId,
        title: product.title,
        option_values: product.option_values,
        variant_of: product.variant_of,
        stock,
        threshold,
        days_of_cover: dailyPace ? Math.round((stock / dailyPace) * 10) / 10 : null,
        sales_last_30d: sales30d,
        storefront_visible: visible,
      };
      if (stock <= threshold) alerts.push({ ...base, kind: 'low_stock' });
      else if (row.slow_mover) alerts.push({ ...base, kind: 'slow_mover' });
    }
    alerts.sort((a, b) => Number(a.kind !== 'low_stock') - Number(b.kind !== 'low_stock') || (b.sales_last_30d ?? 0) - (a.sales_last_30d ?? 0));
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

  async getPricingContext(_session: MerchantSessionContext, listingId: string): Promise<PricingContext | null> {
    const product = this.product(listingId);
    if (!product) return null;
    if (hasOptions(product)) {
      return familyPricingContext(
        product,
        product.variants.map((v) => this.pricingContext(v)),
        this.config,
      );
    }
    return this.pricingContext(product);
  }

  private pricingContext(product: ProductDetails): PricingContext {
    const row = this.stateRow(product.product_id);
    const unitCost = typeof row.unit_cost === 'number' ? row.unit_cost : null;
    const sales30d = Number(row.sales_last_30d ?? 0);
    const demand = sales30d >= 35 ? 'rising' : sales30d <= 5 ? 'falling' : 'steady';
    return {
      listing_id: product.product_id,
      current_price: product.price,
      currency: product.currency,
      unit_cost: unitCost,
      margin_pct: unitCost ? marginPct(product.price, unitCost) : null,
      min_price: unitCost ? round2(unitCost * 1.15) : null,
      min_price_basis: unitCost ? 'cost' : null,
      max_price: round2(product.price * 1.35),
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

  async stageListingUpdate(session: MerchantSessionContext, listingId: string, fields: Record<string, unknown>, note?: string): Promise<StagedChange> {
    const listing = await this.getListing(session, listingId);
    if (!listing) throw new Error(`no listing ${listingId}`);
    refuseSharedContent(listing, fields);
    const items: ChangeItem[] = Object.entries(fields).map(([name, value]) => ({
      target: listing.listing_id,
      field: name,
      before: (listing as unknown as Record<string, unknown>)[name] ?? listing.attributes[name] ?? null,
      after: value,
    }));
    return this.ledger.stage({ kind: 'listing_update', summary: note ?? `Update listing content on ${listing.listing_id}`, items, actor: session.operator, actorKind: 'agent' });
  }

  async stagePriceUpdate(session: MerchantSessionContext, items: PriceUpdateItem[], note?: string): Promise<StagedChange> {
    const changeItems: ChangeItem[] = [];
    let marginImpact = 0;
    let costed = true;
    const margins: Array<[number, number]> = [];
    const marginNotes: string[] = [];
    let currency: string | undefined;
    for (const item of items) {
      const product = this.product(item.listing_id);
      if (!product) throw new Error(`no listing ${item.listing_id}`);
      if (hasOptions(product)) throw new Error(`${product.product_id} is priced per variant`);
      const resolved = product.product_id;
      refuseOutsideRange(resolved, item.new_price, this.pricingContext(product));
      const before = product.price;
      currency ??= product.currency;
      const row = this.stateRow(resolved);
      const unitCost = typeof row.unit_cost === 'number' ? row.unit_cost : null;
      const pace = Number(row.sales_last_30d ?? 0) / 30;
      if (unitCost === null) costed = false;
      else {
        marginImpact += (item.new_price - before) * pace * 7;
        const marginBefore = marginPct(before, unitCost);
        const marginAfter = marginPct(item.new_price, unitCost);
        margins.push([marginBefore, marginAfter]);
        marginNotes.push(`${resolved} margin: ${marginBefore}% → ${marginAfter}% (${(marginAfter - marginBefore >= 0 ? '+' : '') + (marginAfter - marginBefore).toFixed(1)} pts)`);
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
      marginImpact: costed ? round2(marginImpact) : null,
      marginBeforePct: margins.length === 1 ? margins[0]![0] : null,
      marginAfterPct: margins.length === 1 ? margins[0]![1] : null,
      guardrailNotes: margins.length > 1 ? marginNotes : null,
    });
  }

  async stageInventoryAction(session: MerchantSessionContext, items: InventoryActionItem[], note?: string): Promise<StagedChange> {
    const changeItems: ChangeItem[] = [];
    for (const item of items) {
      const product = this.product(item.listing_id);
      if (!product) throw new Error(`no listing ${item.listing_id}`);
      const resolved = product.product_id;
      const row = this.stateRow(resolved);
      let current: unknown = Number(row.stock ?? this.defaultStock);
      let after: unknown;
      let field: string;
      if (item.action === 'restock') {
        if (hasOptions(product)) throw new Error(`${resolved} is restocked per variant`);
        after = Number(current) + (item.quantity ?? 0);
        field = 'stock';
      } else {
        after = item.action === 'pause' ? 'paused' : 'active';
        field = 'status';
        current = this.listing(resolved)?.status ?? null;
      }
      changeItems.push({ target: resolved, field, before: current, after });
    }
    return this.ledger.stage({ kind: 'inventory_action', summary: note ?? `Inventory action for ${items.length} listing(s)`, items: changeItems, actor: session.operator, actorKind: 'agent' });
  }

  async stagePromotion(session: MerchantSessionContext, promotion: PromotionDraft): Promise<StagedChange> {
    const items: ChangeItem[] = [];
    let marginImpact = 0;
    const margins: Array<[number, number]> = [];
    const marginNotes: string[] = [];
    let currency: string | undefined;
    const requested = promotion.listing_ids.map((id) => [id, this.product(id)] as const);
    const missing = requested.find(([, found]) => !found);
    if (missing) throw new Error(`no listing ${missing[0]}`);
    for (const product of promotionTargets(requested.map(([, p]) => p!))) {
      const listingId = product.product_id;
      currency ??= product.currency;
      const row = this.stateRow(listingId);
      const pace = Number(row.sales_last_30d ?? 0) / 30;
      const discountValue = (product.price * promotion.discount_pct) / 100;
      marginImpact -= discountValue * pace * 7;
      const promoPrice = round2(product.price * (1 - promotion.discount_pct / 100));
      const unitCost = Number(row.unit_cost ?? 0);
      if (unitCost && promoPrice > 0) {
        const marginBefore = marginPct(product.price, unitCost);
        const marginAfter = marginPct(promoPrice, unitCost);
        margins.push([marginBefore, marginAfter]);
        marginNotes.push(`${listingId} margin: ${marginBefore}% → ${marginAfter}% (${(marginAfter - marginBefore >= 0 ? '+' : '') + (marginAfter - marginBefore).toFixed(1)} pts) for the window`);
      }
      items.push({ target: listingId, field: 'promotion_price', before: product.price, after: promoPrice });
    }
    return this.ledger.stage({
      kind: 'promotion',
      summary: `${promotion.name} (${Math.round(promotion.discount_pct)}% off, ${promotion.starts} to ${promotion.ends})`,
      items,
      actor: session.operator,
      actorKind: 'agent',
      currency,
      marginImpact: round2(marginImpact),
      marginBeforePct: margins.length === 1 ? margins[0]![0] : null,
      marginAfterPct: margins.length === 1 ? margins[0]![1] : null,
      guardrailNotes: margins.length > 1 ? marginNotes : null,
    });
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
    return this.ledger.discard(changeId, session.operator, actorKind);
  }

  /** Write an applied change through to the shared catalog. An applied promotion is recorded
   *  on the product as a `promotion` attribute; the standing price stays. */
  private applyToLiveState(change: StagedChange): void {
    for (const item of change.items) {
      const product = this.product(item.target);
      if (product && change.kind === 'promotion') {
        product.attributes.promotion = `${change.summary}: ${Number(item.after).toFixed(2)}`;
      }
      if (product && (change.kind === 'price_update' || change.kind === 'inventory_action' || change.kind === 'listing_update')) {
        const row = this.stateRow(item.target);
        const family = product.variant_of ? this.product(product.variant_of) : null;
        if (change.kind === 'price_update') {
          product.price = Number(item.after);
          row.last_price_change = isoDate(new Date());
        } else if (change.kind === 'inventory_action') {
          if (item.field === 'stock') {
            row.stock = Number(row.stock ?? this.defaultStock) + (Number(item.after) - Number(item.before ?? 0));
            product.in_stock = Number(row.stock) > 0 && row.status !== 'paused';
          } else if (item.field === 'status') {
            row.status = item.after === 'paused' ? 'paused' : 'active';
            for (const variant of product.variants.length ? product.variants : [product]) {
              const variantRow = this.stateRow(variant.product_id);
              if (hasOptions(product)) {
                if (item.after === 'paused') variantRow.status = 'paused';
                else delete variantRow.status;
              }
              variant.in_stock = item.after !== 'paused' && Number(variantRow.stock ?? 1) > 0;
            }
          }
          const stock = Number(row.stock ?? this.defaultStock);
          const threshold = Number(row.threshold ?? this.defaultThreshold);
          if (product.in_stock && !hasOptions(product) && stock > 0 && stock <= threshold) product.attributes[LOW_STOCK_ATTRIBUTE] = String(stock);
          else delete product.attributes[LOW_STOCK_ATTRIBUTE];
        }
        refreshFamily(family ?? product);
        if (change.kind === 'listing_update') {
          if (FAMILY_CONTENT_FIELDS.has(item.field)) shareContent(product, item.field, item.after);
          else if (item.field === 'content_quality') row.content_quality = item.after;
          else {
            product.attributes[item.field] = String(item.after);
            const missing = (row.missing_attributes as string[] | undefined) ?? [];
            row.missing_attributes = missing.filter((f) => f !== item.field);
          }
          if (row.content_quality === 'needs_work' && (item.field === 'short_description' || item.field === 'long_description')) row.content_quality = 'good';
        }
      } else if (change.kind === 'campaign') {
        applyCampaignItem(this.campaigns, item);
      }
    }
  }

  // ------------------------------------------------------------------
  // Analysis queries
  // ------------------------------------------------------------------

  async getAnalysisSchema(session: MerchantSessionContext): Promise<string | null> {
    return session.merchantId === this.merchantId ? MockRetailMerchant.ANALYSIS_SCHEMA_NOTES : null;
  }

  /** An in-memory database built from the current state, so queries see what the read tools
   *  see; `query_only` then refuses writes. */
  private analysisConnection(): Database {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE daily_metrics (date TEXT, sales REAL, orders INTEGER, traffic INTEGER, kids_room_sales REAL)');
    const insertDaily = db.prepare('INSERT INTO daily_metrics VALUES (?, ?, ?, ?, ?)');
    for (const r of this.daily) insertDaily.run(String(r.date), Number(r.sales), Number(r.orders), Number(r.traffic), r.kids_room_sales === undefined ? null : Number(r.kids_room_sales));
    db.exec(
      'CREATE TABLE listings (listing_id TEXT, title TEXT, category TEXT, status TEXT, price REAL, stock INTEGER, content_quality TEXT, sales_last_30d INTEGER, return_rate_pct REAL, unit_cost REAL)',
    );
    const insertListing = db.prepare('INSERT INTO listings VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const listing of this.allListings()) {
      const row = this.stateRow(listing.listing_id);
      insertListing.run(
        listing.listing_id,
        listing.title,
        listing.category ?? null,
        listing.status,
        listing.price,
        listing.stock,
        listing.content_quality ?? null,
        typeof row.sales_last_30d === 'number' ? row.sales_last_30d : null,
        typeof row.return_rate_pct === 'number' ? row.return_rate_pct : null,
        typeof row.unit_cost === 'number' ? row.unit_cost : null,
      );
    }
    db.exec('CREATE TABLE campaigns (campaign_id TEXT, name TEXT, status TEXT, channel TEXT, budget REAL, spend REAL, revenue REAL, starts TEXT, ends TEXT)');
    const insertCampaign = db.prepare('INSERT INTO campaigns VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const c of this.campaigns.values()) insertCampaign.run(c.campaign_id, c.name, c.status, c.channel ?? null, c.budget, c.spend ?? null, c.revenue ?? null, c.starts ?? null, c.ends ?? null);
    db.exec('PRAGMA query_only = ON');
    return db;
  }

  async executeAnalysisQuery(session: MerchantSessionContext, sql: string): Promise<AnalysisTable | null> {
    if (session.merchantId !== this.merchantId) throw new Error("analysis queries are scoped to this store's own sessions");
    const reason = checkAnalysisSql(sql);
    if (reason) throw new Error(`query refused: ${reason}`);
    const db = this.analysisConnection();
    try {
      const statement = db.prepare(sql);
      const columns = statement.columnNames;
      const fetched = statement.values() as unknown[][];
      const truncated = fetched.length > this.config.maxAnalysisRows;
      const rows = fetched.slice(0, this.config.maxAnalysisRows);
      return { columns, rows, row_count: rows.length, truncated, note: truncated ? 'row-capped' : undefined };
    } finally {
      db.close();
    }
  }

  // ------------------------------------------------------------------
  // Merchant context
  // ------------------------------------------------------------------

  async getMerchantContext(session: MerchantSessionContext): Promise<Record<string, unknown> | null> {
    const counts = this.alertCounts();
    const latest = String(this.daily[this.daily.length - 1]!.date);
    const latestDate = parseIsoDate(latest)!;
    const weekStart = isoDate(new Date(latestDate.getTime() - 6 * 86_400_000));
    return {
      store: this.storefront.storeName,
      operator: session.operator,
      current_period: `${weekStart}/${latest}`,
      catalog_size: this.storefront.products.size,
      limitations: [
        { source: 'campaigns', note: 'email sends report spend only; their attributed revenue is not available' },
        { source: 'orders', note: 'order and sales history covers the last 90 days' },
      ],
      alerts: { low_stock: counts.low_stock, slow_movers: counts.slow_movers, order_issues: counts.order_issues, pending_changes: counts.pending_changes },
    };
  }
}
