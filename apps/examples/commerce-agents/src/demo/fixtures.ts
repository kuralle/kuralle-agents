// Helpers the mock storefronts share: fixture loading, keyword search, help-content search,
// and order re-dating. Each mock keeps its own field weights, synonyms, and filters; what is
// here is the part that must rank the same way in every vertical.

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { addDays, daysBetween, isoDate, parseIsoDate, utcToday } from '../common/types.js';
import type { Cart, CartItem, Order, Policy, Product, ProductDetails, SearchFilters, UserPreferences } from '../shopping/types.js';

const WORD = /[a-z0-9]+/g;
const ISO_DATE = /\d{4}-\d{2}-\d{2}/g;
const IN_FLIGHT_STATUSES = new Set(['processing', 'shipped', 'delayed']);

const HELP_STOPWORDS = new Set(
  'a an and any are as at be by can do does for from get how i if in is it its me my of on or so that the there this to up we what when which will with you your'.split(' '),
);

const VARIANT_INHERITS = ['title', 'brand', 'price', 'currency', 'rating', 'review_count', 'image_url', 'category', 'short_description', 'long_description', 'specs'] as const;

export function verticalDataDir(vertical: string): string {
  return resolve(import.meta.dirname, '../verticals', vertical, 'data');
}

export function loadJson<T = Record<string, unknown>>(dataDir: string, filename: string): T {
  return JSON.parse(readFileSync(join(dataDir, filename), 'utf8')) as T;
}

type RawProduct = Record<string, unknown> & { product_id: string; variants?: RawProduct[] };

function productFromRaw(raw: Record<string, unknown>): ProductDetails {
  return {
    product_id: String(raw.product_id),
    title: String(raw.title ?? ''),
    brand: raw.brand as string | undefined,
    price: Number(raw.price ?? 0),
    currency: (raw.currency as string | undefined) ?? 'USD',
    rating: raw.rating as number | undefined,
    review_count: raw.review_count as number | undefined,
    image_url: raw.image_url as string | undefined,
    category: raw.category as string | undefined,
    labels: [...((raw.labels as string[] | undefined) ?? [])],
    attributes: { ...((raw.attributes as Record<string, string> | undefined) ?? {}) },
    in_stock: raw.in_stock === undefined ? true : Boolean(raw.in_stock),
    short_description: raw.short_description as string | undefined,
    options: { ...((raw.options as Record<string, string[]> | undefined) ?? {}) },
    option_values: { ...((raw.option_values as Record<string, string> | undefined) ?? {}) },
    variant_of: raw.variant_of as string | undefined,
    long_description: raw.long_description as string | undefined,
    specs: { ...((raw.specs as Record<string, string> | undefined) ?? {}) },
    review_highlights: [...((raw.review_highlights as string[] | undefined) ?? [])],
    variants: [],
  };
}

export interface LoadedCatalog {
  raw: Record<string, unknown>;
  /** Plain products and family records, the rows a search ranks. */
  listings: Map<string, ProductDetails>;
  /** Variants keyed by their own id; each is the same object its family lists. */
  variants: Map<string, ProductDetails>;
}

/** A family record authors its variants compactly; each variant is filled in from the family,
 *  gets `variant_of`, and lands in `variants` keyed by its own id. */
export function loadCatalog(dataDir: string): LoadedCatalog {
  const raw = loadJson(dataDir, 'catalog.json');
  const listings = new Map<string, ProductDetails>();
  const variants = new Map<string, ProductDetails>();
  for (const entry of raw.products as RawProduct[]) {
    const { variants: compactVariants, ...family } = entry;
    const familyVariants: ProductDetails[] = [];
    for (const compact of compactVariants ?? []) {
      const filled: Record<string, unknown> = {};
      for (const key of VARIANT_INHERITS) if (key in family) filled[key] = family[key];
      Object.assign(filled, compact);
      filled.variant_of = family.product_id;
      filled.attributes = { ...((family.attributes as Record<string, string>) ?? {}), ...((compact.attributes as Record<string, string>) ?? {}) };
      const variant = productFromRaw(filled);
      variants.set(variant.product_id, variant);
      familyVariants.push(variant);
    }
    const record = productFromRaw(family);
    if (familyVariants.length) {
      if (!Object.keys(record.options).length) record.options = optionsOf(familyVariants);
      record.in_stock = familyVariants.some((v) => v.in_stock);
    }
    record.variants = familyVariants;
    listings.set(record.product_id, record);
  }
  return { raw, listings, variants };
}

/** Re-derive a family's own price and stock flag after one of its variants changed. */
export function refreshFamily(family: ProductDetails): void {
  if (!family.variants.length) return;
  const sellable = family.variants.filter((v) => v.in_stock);
  family.in_stock = sellable.length > 0;
  family.price = Math.min(...(sellable.length ? sellable : family.variants).map((v) => v.price));
}

export function optionsOf(variants: readonly Product[]): Record<string, string[]> {
  const options: Record<string, string[]> = {};
  for (const variant of variants) {
    for (const [option, value] of Object.entries(variant.option_values)) {
      const values = (options[option] ??= []);
      if (!values.includes(value)) values.push(value);
    }
  }
  return options;
}

export function unavailableDetail(product: Product, family: ProductDetails | null): string {
  if (family && family.product_id !== product.product_id) {
    const inStock = family.variants.filter((v) => v.in_stock).map((v) => v.product_id);
    const listed = inStock.length ? inStock.slice(0, 6).join(', ') : 'no other variant';
    return `${product.product_id} is out of stock; in-stock variants of ${family.product_id}: ${listed}`;
  }
  return `${product.product_id} is out of stock`;
}

export function optionText(product: Product): string {
  return Object.entries(product.options)
    .map(([option, values]) => `${option} ${values.join(' ')}`)
    .join(' ');
}

export function loadUsers(dataDir: string): Map<string, UserPreferences> {
  const users = new Map<string, UserPreferences>();
  for (const user of loadJson(dataDir, 'users.json').users as Array<Record<string, unknown>>) {
    users.set(String(user.user_id), {
      user_id: String(user.user_id),
      display_name: user.display_name as string | undefined,
      loyalty_tier: user.loyalty_tier as string | undefined,
      default_location: user.default_location as string | undefined,
      preferences: { ...((user.preferences as Record<string, string>) ?? {}) },
    });
  }
  return users;
}

export function preferencesOf(users: Map<string, UserPreferences>, userId: string): UserPreferences {
  return users.get(userId) ?? { user_id: userId, display_name: 'Guest', preferences: {} };
}

export type OwnedOrder = { userId: string; order: Order };

export function loadOrders(dataDir: string): OwnedOrder[] {
  const raw = redateInFlightOrders(loadJson(dataDir, 'orders.json'));
  return (raw.orders as Array<Record<string, unknown>>).map((entry) => {
    const { user_id, ...rest } = entry;
    const order: Order = {
      order_id: String(rest.order_id),
      status: rest.status as Order['status'],
      placed_at: String(rest.placed_at),
      items: ((rest.items as Array<Record<string, unknown>>) ?? []).map((item) => ({
        product_id: String(item.product_id),
        title: String(item.title ?? ''),
        quantity: Number(item.quantity ?? 1),
        price: Number(item.price ?? 0),
        option_values: { ...((item.option_values as Record<string, string>) ?? {}) },
        variant_of: item.variant_of as string | undefined,
      })),
      total: Number(rest.total ?? 0),
      currency: (rest.currency as string | undefined) ?? 'USD',
      estimated_delivery: rest.estimated_delivery as string | undefined,
      tracking_url: rest.tracking_url as string | undefined,
    };
    return { userId: String(user_id), order };
  });
}

export function loadPolicies(dataDir: string): Policy[] {
  return (loadJson(dataDir, 'policies.json').policies as Policy[]).map((p) => ({ ...p }));
}

/** The whole weeks from the day a fixture was written for to today, in milliseconds. */
export function weeksSince(authoredToday: Date, today: Date = utcToday()): number {
  return Math.max(0, Math.floor(daysBetween(authoredToday, today) / 7)) * 7 * 86_400_000;
}

export function anchoredShift(raw: Record<string, unknown>, today?: Date): number {
  const anchor = typeof raw.dates_anchored_to === 'string' ? parseIsoDate(raw.dates_anchored_to) : null;
  return anchor ? weeksSince(anchor, today) : 0;
}

export function shiftDay(day: string, shiftMs: number): string {
  const parsed = parseIsoDate(day);
  return parsed ? isoDate(new Date(parsed.getTime() + shiftMs)) : day;
}

export function redateInFlightOrders(raw: Record<string, unknown>): Record<string, unknown> {
  const anchor = typeof raw.dates_anchored_to === 'string' ? parseIsoDate(raw.dates_anchored_to) : null;
  if (!anchor) return raw;
  const delta = daysBetween(anchor, utcToday()) * 86_400_000;
  const every = Boolean(raw.redate_all_orders);
  for (const order of (raw.orders as Array<Record<string, unknown>>) ?? []) {
    if (!every && !IN_FLIGHT_STATUSES.has(String(order.status))) continue;
    const placed = new Date(Date.parse(String(order.placed_at)) + delta);
    order.placed_at = placed.toISOString().replace('.000Z', 'Z');
    if (typeof order.estimated_delivery === 'string') {
      order.estimated_delivery = order.estimated_delivery.replace(ISO_DATE, (match) => shiftDay(match, delta));
    }
  }
  return raw;
}

export function tokens(text: string): string[] {
  return text.toLowerCase().match(WORD) ?? [];
}

export function stem(token: string): string {
  return token.length > 3 && token.endsWith('s') ? token.slice(0, -1) : token;
}

/** Each query token scores the weight of the best field it (or a synonym) appears in. */
export function keywordScore(
  fields: Record<string, string>,
  weights: Record<string, number>,
  queryTokens: readonly string[],
  synonyms: Record<string, string[]>,
): number {
  const stemmedFields = new Map<string, Set<string>>();
  for (const [name, text] of Object.entries(fields)) stemmedFields.set(name, new Set(tokens(text).map(stem)));
  let score = 0;
  for (const token of queryTokens) {
    const stemmed = stem(token);
    const candidates = [stemmed, ...(synonyms[stemmed] ?? []).map(stem)];
    let best = 0;
    for (const [name, weight] of Object.entries(weights)) {
      const set = stemmedFields.get(name);
      if (set && candidates.some((c) => set.has(c)) && weight > best) best = weight;
    }
    score += best;
  }
  return score;
}

export function withinPriceAndRating(product: ProductDetails, filters: SearchFilters): boolean {
  if (filters.min_price !== undefined && product.price < filters.min_price) return false;
  if (filters.max_price !== undefined && product.price > filters.max_price) return false;
  return filters.min_rating === undefined || (product.rating ?? 0) >= filters.min_rating;
}

/** Category and attribute filters as the agent's taxonomy guesses: a named attribute must
 *  contain the wanted value; an attribute the product lacks is looked for across its
 *  attributes and title. */
export function matchesAttributeFilters(product: ProductDetails, filters: SearchFilters, ignore: ReadonlySet<string> = new Set()): boolean {
  if (filters.category && !(product.category ?? '').toLowerCase().includes(filters.category.toLowerCase())) return false;
  const haystack =
    Object.entries(product.attributes)
      .map(([k, v]) => `${k}=${v}`.toLowerCase())
      .join(' ') +
    ' ' +
    product.title.toLowerCase();
  for (const [key, value] of Object.entries(filters.attributes)) {
    if (ignore.has(key)) continue;
    const actual = product.attributes[key];
    const target = actual !== undefined ? actual.toLowerCase() : haystack;
    if (!target.includes(String(value).toLowerCase())) return false;
  }
  return true;
}

export interface RankOptions {
  score: (product: ProductDetails, queryTokens: string[]) => number;
  hardFilter: (product: ProductDetails, filters: SearchFilters) => boolean;
  softFilter: (product: ProductDetails, filters: SearchFilters) => boolean;
  relevanceTiebreak?: (product: ProductDetails) => number;
}

/** The ranking every mock uses: hard filters, then a relevance cutoff at half the best score,
 *  then the soft filters (dropped again if they would empty the result), then the sort. */
export function rankProducts(
  products: Iterable<ProductDetails>,
  query: string,
  filters: SearchFilters | undefined,
  limit: number,
  options: RankOptions,
): ProductDetails[] {
  const queryTokens = tokens(query);
  if (!queryTokens.length) return [];
  const tiebreak = options.relevanceTiebreak ?? ((product: ProductDetails) => -(product.rating ?? 0));
  let scored: Array<[number, ProductDetails]> = [];
  for (const product of products) {
    if (filters && !options.hardFilter(product, filters)) continue;
    const points = options.score(product, queryTokens);
    if (points > 0) scored.push([points, product]);
  }
  if (scored.length) {
    const best = Math.max(...scored.map(([points]) => points));
    scored = scored.filter(([points]) => points >= best / 2);
  }
  if (filters) {
    const narrowed = scored.filter(([, product]) => options.softFilter(product, filters));
    if (narrowed.length) scored = narrowed;
  }
  const sort = filters?.sort ?? 'relevance';
  if (sort === 'price_asc') scored.sort((a, b) => a[1].price - b[1].price);
  else if (sort === 'price_desc') scored.sort((a, b) => b[1].price - a[1].price);
  else if (sort === 'rating') scored.sort((a, b) => (b[1].rating ?? 0) - (a[1].rating ?? 0));
  else scored.sort((a, b) => b[0] - a[0] || tiebreak(a[1]) - tiebreak(b[1]));
  return scored.slice(0, limit).map(([, product]) => product);
}

export function findById<T>(items: Map<string, T>, wanted: string): string | null {
  if (items.has(wanted)) return wanted;
  const lowered = wanted.toLowerCase();
  for (const key of items.keys()) if (key.toLowerCase() === lowered) return key;
  return null;
}

export function findProduct(listings: Map<string, ProductDetails>, variants: Map<string, ProductDetails>, productId: string): ProductDetails | null {
  for (const index of [listings, variants]) {
    const exact = index.get(productId);
    if (exact) return exact;
  }
  for (const index of [listings, variants]) {
    const key = findById(index, productId);
    if (key) return index.get(key)!;
  }
  return null;
}

function helpTerms(text: string): Set<string> {
  return new Set(tokens(text).filter((t) => !HELP_STOPWORDS.has(t)).map(stem));
}

/** Help entries ranked by term overlap; a hit in the title or category counts double. */
export function searchHelp(policies: readonly Policy[], query: string, limit = 3): Policy[] {
  const queryTerms = helpTerms(query);
  if (!queryTerms.size) return [];
  const scored: Array<[number, Policy]> = [];
  for (const policy of policies) {
    const heading = helpTerms(`${policy.title} ${policy.category ?? ''}`);
    const body = helpTerms(policy.content);
    let headingHits = 0;
    let bodyHits = 0;
    for (const term of queryTerms) {
      if (heading.has(term)) headingHits += 1;
      if (body.has(term)) bodyHits += 1;
    }
    const points = 2 * headingHits + bodyHits;
    if (points) scored.push([points, policy]);
  }
  scored.sort((a, b) => b[0] - a[0]);
  return scored.slice(0, limit).map(([, policy]) => policy);
}

export function ordersFor(orders: readonly OwnedOrder[], userId: string, limit: number): Order[] {
  return orders
    .filter((o) => o.userId === userId)
    .map((o) => o.order)
    .sort((a, b) => Date.parse(b.placed_at) - Date.parse(a.placed_at))
    .slice(0, limit);
}

export function newestOrders(orders: readonly OwnedOrder[], limit: number): Order[] {
  return orders
    .map((o) => o.order)
    .sort((a, b) => Date.parse(b.placed_at) - Date.parse(a.placed_at))
    .slice(0, limit);
}

export function findOrder(orders: readonly OwnedOrder[], userId: string, orderId: string): Order | null {
  const wanted = orderId.toLowerCase();
  return orders.find((o) => o.userId === userId && o.order.order_id.toLowerCase() === wanted)?.order ?? null;
}

export function cartLine(product: ProductDetails, quantity: number): CartItem {
  return {
    product_id: product.product_id,
    title: product.title,
    price: product.price,
    quantity,
    image_url: product.image_url,
    option_values: { ...product.option_values },
    variant_of: product.variant_of,
  };
}

/** Per-session cart lines for a mock whose cart is plain state. */
export class SessionCarts {
  private readonly lines = new Map<string, Map<string, CartItem>>();

  linesOf(sessionId: string): Map<string, CartItem> {
    let lines = this.lines.get(sessionId);
    if (!lines) {
      lines = new Map();
      this.lines.set(sessionId, lines);
    }
    return lines;
  }

  cart(sessionId: string): Cart {
    return { items: [...this.linesOf(sessionId).values()], currency: 'USD' };
  }

  put(sessionId: string, product: ProductDetails, quantity: number): Cart {
    this.linesOf(sessionId).set(product.product_id, cartLine(product, quantity));
    return this.cart(sessionId);
  }

  setQuantity(sessionId: string, productId: string, quantity: number): Cart {
    const lines = this.linesOf(sessionId);
    const existing = lines.get(productId);
    if (existing) lines.set(productId, { ...existing, quantity });
    return this.cart(sessionId);
  }

  remove(sessionId: string, productId: string): Cart {
    this.linesOf(sessionId).delete(productId);
    return this.cart(sessionId);
  }

  reset(sessionId: string): void {
    this.lines.delete(sessionId);
  }
}

export { addDays };
