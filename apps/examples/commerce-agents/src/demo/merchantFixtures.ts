// Helpers the mock merchant backends share: fixture loading, the daily-metrics window
// arithmetic, listing lookup and filtering, campaign staging, and the promotion-window
// bookkeeping the portals chart.

import { ChangeNotApplicable } from '../merchant/backend.js';
import type { ChangeLedger } from '../merchant/changes.js';
import type { MerchantAgentConfig } from '../merchant/config.js';
import type {
  AlertCounts,
  BusinessSnapshot,
  Campaign,
  CampaignDraft,
  ChangeItem,
  InventoryAlert,
  Listing,
  ListingFilters,
  PricingContext,
  StagedChange,
} from '../merchant/types.js';
import { OrderIssue } from '../merchant/types.js';
import { addDays, isoDate, parseIsoDate, round1, round2, utcToday } from '../common/types.js';
import type { ProductDetails } from '../shopping/types.js';
import { anchoredShift, loadJson, shiftDay, weeksSince } from './fixtures.js';

export type DailyRows = Array<Record<string, number | string>>;

const ID_SEPARATORS = /[\s,;]+/;
const BROWSE_QUERIES = new Set(['', '*', 'all']);

export function loadCampaigns(dataDir: string): Map<string, Campaign> {
  const raw = loadJson(dataDir, 'merchant_campaigns.json');
  const shift = anchoredShift(raw);
  const campaigns = new Map<string, Campaign>();
  for (const row of raw.campaigns as Array<Record<string, unknown>>) {
    const campaign = { ...row } as unknown as Campaign;
    for (const key of ['starts', 'ends'] as const) if (typeof row[key] === 'string') campaign[key] = shiftDay(row[key] as string, shift);
    campaigns.set(campaign.campaign_id, campaign);
  }
  return campaigns;
}

export function loadIssues(dataDir: string): OrderIssue[] {
  const raw = loadJson(dataDir, 'merchant_messages.json');
  const shift = anchoredShift(raw);
  return (raw.issues as Array<Record<string, unknown>>).map((row) => {
    const issue = { ...row } as unknown as OrderIssue;
    if (typeof row.opened_at === 'string' && shift) {
      issue.opened_at = new Date(Date.parse(row.opened_at) + shift).toISOString().replace('.000Z', 'Z');
    }
    return issue;
  });
}

function rebase(rows: DailyRows, key: string): DailyRows {
  if (!rows.length) return rows;
  const last = parseIsoDate(String(rows[rows.length - 1]![key]));
  if (!last) return rows;
  const shift = weeksSince(addDays(last, 1));
  if (!shift) return rows;
  return rows.map((row) => ({ ...row, [key]: shiftDay(String(row[key]), shift) }));
}

/** A dated series shifted so its last row lands in the week before today. */
export function rebaseDaily(rows: DailyRows): DailyRows {
  return rebase(rows, 'date');
}

export function rebaseWeeks(rows: DailyRows): DailyRows {
  return rebase(rows, 'week_start');
}

/** The rows for a period (7 days unless it names 30 or 90 days or an ISO date range) plus the
 *  prior window of the same length and the period's label. */
export function metricWindow(rows: DailyRows, period: string | undefined): [DailyRows, DailyRows, string] {
  let days = 7;
  if (period) {
    const cleaned = period.trim().toLowerCase();
    if (['last_30_days', 'last 30 days', '30d'].includes(cleaned)) days = 30;
    else if (['last_90_days', 'last 90 days', '90d', 'quarter'].includes(cleaned)) days = Math.min(90, rows.length);
    else if (cleaned.includes('/')) {
      const [startText, endText] = cleaned.split('/', 2);
      const start = parseIsoDate(startText!.trim());
      const end = parseIsoDate(endText!.trim());
      if (start && end) {
        const selected = rows.filter((r) => {
          const date = parseIsoDate(String(r.date));
          return date && date >= start && date <= end;
        });
        if (selected.length) {
          days = selected.length;
          const endIndex = rows.indexOf(selected[selected.length - 1]!) + 1;
          const prior = rows.slice(Math.max(0, endIndex - 2 * days), endIndex - days);
          return [selected, prior, `${selected[0]!.date}/${selected[selected.length - 1]!.date}`];
        }
      }
    }
  }
  const current = rows.slice(-days);
  const prior = rows.slice(-2 * days, -days);
  return [current, prior, `${current[0]?.date}/${current[current.length - 1]?.date}`];
}

export function changePct(current: number, prior: number): number | null {
  if (prior <= 0) return null;
  return round1(((current - prior) / prior) * 100);
}

export function marginPct(price: number, unitCost: number): number {
  return round1(((price - unitCost) / price) * 100);
}

export function alertCounts(alerts: readonly InventoryAlert[], issues: readonly unknown[], ledger: ChangeLedger): AlertCounts {
  return {
    low_stock: alerts.filter((a) => a.kind === 'low_stock').length,
    slow_movers: alerts.filter((a) => a.kind === 'slow_mover').length,
    order_issues: issues.length,
    pending_changes: ledger.pending().length,
  };
}

function sum(rows: DailyRows, key: string): number {
  return rows.reduce((total, r) => total + Number(r[key] ?? 0), 0);
}

export function snapshotOf(
  rows: DailyRows,
  period: string | undefined,
  options: { salesKey?: string; ordersKey?: string; currency: string; alerts: AlertCounts },
): BusinessSnapshot {
  const salesKey = options.salesKey ?? 'sales';
  const ordersKey = options.ordersKey ?? 'orders';
  const [current, prior, label] = metricWindow(rows, period);
  const sales = round2(sum(current, salesKey));
  const orders = sum(current, ordersKey);
  const traffic = sum(current, 'traffic');
  const priorSales = prior.length ? round2(sum(prior, salesKey)) : 0;
  const priorOrders = prior.length ? sum(prior, ordersKey) : 0;
  const priorTraffic = prior.length ? sum(prior, 'traffic') : 0;
  const conversion = traffic ? round2((orders / traffic) * 100) : 0;
  const priorConversion = priorTraffic ? round2((priorOrders / priorTraffic) * 100) : 0;
  return {
    period: label,
    compare_to: prior.length ? `${prior[0]!.date}/${prior[prior.length - 1]!.date}` : undefined,
    sales,
    orders,
    traffic,
    conversion_rate: conversion,
    average_order_value: orders ? round2(sales / orders) : 0,
    sales_change_pct: changePct(sales, priorSales),
    orders_change_pct: changePct(orders, priorOrders),
    traffic_change_pct: changePct(traffic, priorTraffic),
    conversion_change_pct: priorConversion ? changePct(conversion, priorConversion) : null,
    currency: options.currency,
    alerts: options.alerts,
  };
}

/** The records a promotion prices: each plain product, and every variant of a family, once each. */
export function promotionTargets(products: Iterable<ProductDetails>): ProductDetails[] {
  const targets: ProductDetails[] = [];
  for (const product of products) {
    for (const target of product.variants.length ? product.variants : [product]) {
      if (!targets.includes(target)) targets.push(target);
    }
  }
  return targets;
}

export function familyPricingContext(family: ProductDetails, variants: PricingContext[], config: MerchantAgentConfig): PricingContext {
  return {
    listing_id: family.product_id,
    current_price: variants.length ? Math.min(...variants.map((v) => v.current_price)) : family.price,
    currency: family.currency,
    max_price_delta_pct: config.maxPriceDeltaPct,
    max_promotion_discount_pct: config.maxPromotionDiscountPct,
    variants,
  };
}

export const FAMILY_CONTENT_FIELDS = new Set(['title', 'short_description', 'long_description', 'category']);

export function refuseOutsideRange(listingId: string, newPrice: number, context: PricingContext): void {
  if (context.min_price != null && newPrice < context.min_price) {
    throw new ChangeNotApplicable(`${listingId}: ${newPrice.toFixed(2)} is below the floor of ${context.min_price.toFixed(2)} (${context.min_price_basis ?? 'store rule'}).`);
  }
  if (context.max_price != null && newPrice > context.max_price) {
    throw new ChangeNotApplicable(`${listingId}: ${newPrice.toFixed(2)} is above the ceiling of ${context.max_price.toFixed(2)}.`);
  }
}

export function refuseSharedContent(listing: Listing, fields: Record<string, unknown>): void {
  if (!listing.variant_of) return;
  const shared = Object.keys(fields).filter((f) => FAMILY_CONTENT_FIELDS.has(f)).sort();
  if (shared.length) {
    throw new ChangeNotApplicable(`${shared.join(', ')} is shared by every variant of ${listing.variant_of}; stage the edit against ${listing.variant_of}.`);
  }
}

export function shareContent(product: ProductDetails, field: string, value: unknown): void {
  for (const record of [product, ...product.variants]) (record as unknown as Record<string, unknown>)[field] = value;
}

/** The listing ids a query names outright, in query order. */
export function namedIds(query: string, ids: Iterable<string>): string[] {
  const byFold = new Map<string, string>();
  for (const id of ids) byFold.set(id.toLowerCase(), id);
  const found: string[] = [];
  for (const token of query.trim().split(ID_SEPARATORS)) {
    const id = byFold.get(token.toLowerCase());
    if (id && !found.includes(id)) found.push(id);
  }
  return found;
}

export function isBrowse(query: string): boolean {
  return BROWSE_QUERIES.has(query.trim().toLowerCase());
}

export function filterListings(
  listings: Listing[],
  filters: ListingFilters | undefined,
  limit: number,
  salesOf: (listingId: string) => number,
): Listing[] {
  if (!filters) return listings.slice(0, limit);
  let out = listings;
  if (filters.status) out = out.filter((l) => l.status === filters.status);
  if (filters.category) {
    const wanted = filters.category.toLowerCase();
    out = out.filter((l) => (l.category ?? '').toLowerCase().includes(wanted));
  }
  if (filters.max_stock !== undefined) out = out.filter((l) => l.stock <= filters.max_stock!);
  if (filters.content_quality) out = out.filter((l) => l.content_quality === filters.content_quality);
  if (filters.sort === 'sales_desc') out = [...out].sort((a, b) => salesOf(b.listing_id) - salesOf(a.listing_id));
  else if (filters.sort === 'stock_asc') out = [...out].sort((a, b) => a.stock - b.stock);
  else if (filters.sort === 'price_desc') out = [...out].sort((a, b) => b.price - a.price);
  else if (filters.sort === 'price_asc') out = [...out].sort((a, b) => a.price - b.price);
  return out.slice(0, limit);
}

/** A campaign draft as change items: a budget item when the draft sets one or the campaign is
 *  new, plus the audience and copy the draft carries. */
export function stageCampaignDraft(
  ledger: ChangeLedger,
  campaigns: Map<string, Campaign>,
  draft: CampaignDraft,
  options: { actor: string; currency: string },
): StagedChange {
  const existing = draft.campaign_id ? campaigns.get(draft.campaign_id) : undefined;
  const target = draft.campaign_id ?? draft.name;
  const items: ChangeItem[] = [];
  if (draft.budget !== undefined || !existing) {
    items.push({ target, field: 'budget', before: existing?.budget ?? null, after: draft.budget ?? null });
  }
  for (const name of ['audience', 'copy_text'] as const) {
    const value = draft[name];
    if (value) items.push({ target, field: name, before: null, after: value });
  }
  if (!items.length) throw new ChangeNotApplicable(`${target}: the draft changes no budget, audience, or copy.`);
  return ledger.stage({ kind: 'campaign', summary: `Campaign draft: ${draft.name}`, items, actor: options.actor, actorKind: 'agent', currency: options.currency });
}

export function applyCampaignItem(campaigns: Map<string, Campaign>, item: ChangeItem): void {
  const existing = campaigns.get(item.target);
  if (existing && item.field === 'budget' && item.after != null) campaigns.set(item.target, { ...existing, budget: Number(item.after) });
}

export function stagedPromotionWindows(ledger: ChangeLedger, windows: Map<string, Record<string, unknown>>): Array<Record<string, unknown>> {
  const pending = new Map(ledger.pending().map((c) => [c.change_id, c]));
  const result: Array<Record<string, unknown>> = [];
  for (const [changeId, window] of windows) {
    const change = pending.get(changeId);
    if (!change) continue;
    const entry: Record<string, unknown> = { change_id: changeId, name: window.name, starts: window.starts, ends: window.ends };
    if ('nights' in window) entry.nights = window.nights;
    entry.listing_ids = [...new Set(change.items.map((i) => i.target))].sort();
    result.push(entry);
  }
  return result;
}

export function windowDays(starts: string, ends: string, fallback: number): number {
  const start = parseIsoDate(starts);
  const end = parseIsoDate(ends);
  if (!start || !end) return fallback;
  return Math.max(1, Math.round((end.getTime() - start.getTime()) / 86_400_000) + 1);
}

export { isoDate, utcToday };
