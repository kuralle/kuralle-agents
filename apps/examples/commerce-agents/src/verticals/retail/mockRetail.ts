// The retail example's StorefrontBackend over the fixtures in data/: keyword search,
// per-session carts, fixture orders and policies. An adopter replaces this class with calls
// to their own catalog, cart, and order systems.

import { createHash } from 'node:crypto';
import {
  SessionCarts,
  findOrder,
  findProduct,
  keywordScore,
  loadCatalog,
  loadJson,
  loadOrders,
  loadPolicies,
  loadUsers,
  newestOrders,
  optionText,
  ordersFor,
  preferencesOf,
  rankProducts,
  searchHelp,
  unavailableDetail,
  verticalDataDir,
  withinPriceAndRating,
  type OwnedOrder,
} from '../../demo/fixtures.js';
import type { DemoStorefront } from '../../demo/host.js';
import { Unavailable } from '../../shopping/backend.js';
import {
  hasOptions,
  summaryOf,
  type Cart,
  type FulfillmentOption,
  type Order,
  type Policy,
  type Product,
  type ProductDetails,
  type SearchFilters,
  type ShoppingSessionContext,
  type UserPreferences,
} from '../../shopping/types.js';

export const DATA_DIR = verticalDataDir('retail');

export const DELIVERY_ATTRIBUTE = 'delivery';
export const LOW_STOCK_ATTRIBUTE = 'low_stock';
const STAMPED_ATTRIBUTES = new Set([DELIVERY_ATTRIBUTE, LOW_STOCK_ATTRIBUTE]);

const SEARCH_WEIGHTS = { title: 3.0, brand: 2.0, category: 2.0, attributes: 1.5, description: 1.0 };
const SYNONYMS: Record<string, string[]> = {
  luggage: ['spinner', 'carry-on', 'suitcase'],
  suitcase: ['spinner', 'carry-on', 'luggage'],
  headphones: ['headphone', 'earphones'],
  computer: ['laptop', 'monitor'],
  workout: ['fitness', 'exercise'],
  exercise: ['fitness', 'workout'],
  puppy: ['dog'],
  kitten: ['cat'],
  kid: ['kids', 'children'],
  child: ['kids', 'children'],
  couch: ['sofa'],
  present: ['gift'],
  camping: ['camp', 'tent', 'outdoor'],
  cook: ['cookware', 'kitchen'],
  coffee: ['espresso'],
  sleep: ['sleeping'],
  pack: ['backpack'],
  hike: ['hiking'],
};

const ASPECTS_BY_CATEGORY: Record<string, string[]> = {
  'toys-games': ['Durability', 'Play value', 'Age fit', 'Easy cleanup'],
  'kids-room': ['Easy setup', 'Looks as pictured', 'Durability', 'Kid appeal'],
  'pet-supplies': ['Durability', 'Pet comfort', 'Easy to clean', 'Sizing'],
  'home-kitchen': ['Build quality', 'Easy to clean', 'Performance', 'Value'],
  'office-electronics': ['Build quality', 'Setup', 'Comfort', 'Reliability'],
  'outdoor-camping': ['Weather resistance', 'Pack size', 'Setup', 'Durability'],
  fitness: ['Build quality', 'Grip', 'Sizing', 'Value'],
  travel: ['Durability', 'Packability', 'Wheels & handle', 'Capacity'],
  'beauty-personal-care': ['Gentle formula', 'Scent', 'Results', 'Value'],
  'furniture-bedroom': ['Assembly', 'Comfort', 'Build quality', 'As pictured'],
  grocery: ['Freshness', 'Taste', 'Packaging', 'Value'],
};
const ASPECTS_FALLBACK = ['Quality', 'As described', 'Value'];
const FREIGHT_CATEGORIES = new Set(['office-electronics', 'fitness']);
const FREIGHT_PRICE_FLOOR = 350;
export const FREE_SHIPPING_OVER = 49;
export const STANDARD_SHIPPING: FulfillmentOption = { method: 'delivery', eta: '3-5 business days (standard)', fee: 5.99 };
export const EXPRESS_SHIPPING: FulfillmentOption = { method: 'delivery', eta: '2 business days (express)', fee: 9.99 };
export const FREIGHT_SHIPPING: FulfillmentOption = { method: 'shipping', eta: '5-7 business days (freight)', fee: 29.0 };
const STORE_OPENS = 9;
const STORE_CLOSES = 21;

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export class MockRetail implements DemoStorefront {
  readonly storeName: string;
  readonly products: Map<string, ProductDetails>;
  readonly variants: Map<string, ProductDetails>;
  private readonly users: Map<string, UserPreferences>;
  private readonly orders: OwnedOrder[];
  private readonly policies: Policy[];
  private readonly carts = new SessionCarts();

  constructor(dataDir: string = DATA_DIR) {
    const catalog = loadCatalog(dataDir);
    this.products = catalog.listings;
    this.variants = catalog.variants;
    this.storeName = String(catalog.raw.store_name ?? 'the store');
    this.users = loadUsers(dataDir);
    this.orders = loadOrders(dataDir);
    this.policies = loadPolicies(dataDir);
    this.stampDeliveryPromises();
    this.stampLowStock(dataDir);
  }

  /** A "Get it by <day>" attribute on every in-stock product: boot date plus a stable 2-4 day
   *  offset per product, never a Sunday. */
  private stampDeliveryPromises(): void {
    const boot = new Date();
    for (const product of this.products.values()) {
      if (!product.in_stock) continue;
      const offset = 2 + ([...product.product_id].reduce((sum, ch) => sum + ch.charCodeAt(0), 0) % 3);
      let promised = new Date(boot.getTime() + offset * 86_400_000);
      if (promised.getDay() === 0) promised = new Date(promised.getTime() + 86_400_000);
      const label = `Get it by ${DAY_NAMES[promised.getDay()]}, ${MONTH_NAMES[promised.getMonth()]} ${promised.getDate()}`;
      product.attributes[DELIVERY_ATTRIBUTE] = label;
      for (const variant of product.variants) if (variant.in_stock) variant.attributes[DELIVERY_ATTRIBUTE] = label;
    }
  }

  /** The "only N left" attribute, taken from the same inventory rows the merchant portal shows. */
  private stampLowStock(dataDir: string): void {
    let overlay: Record<string, unknown>;
    try {
      overlay = loadJson(dataDir, 'merchant_inventory.json');
    } catch {
      return;
    }
    const defaultThreshold = Number(overlay.default_threshold ?? 8);
    for (const row of (overlay.inventory as Array<Record<string, unknown>>) ?? []) {
      const product = this.product(String(row.product_id ?? ''));
      if (!product || !product.in_stock) continue;
      const stock = Number(row.stock ?? 0);
      if (stock > 0 && stock <= Number(row.threshold ?? defaultThreshold)) product.attributes[LOW_STOCK_ATTRIBUTE] = String(stock);
    }
  }

  /** The listing an id belongs to: itself, or its family when it is a variant. */
  listingOf(productId: string): ProductDetails | null {
    const record = this.product(productId);
    if (record?.variant_of) return this.products.get(record.variant_of) ?? null;
    return record;
  }

  private searchableText(product: ProductDetails): Record<string, string> {
    return {
      title: product.title,
      brand: product.brand ?? '',
      category: product.category ?? '',
      attributes:
        Object.entries(product.attributes)
          .filter(([k]) => !STAMPED_ATTRIBUTES.has(k))
          .map(([k, v]) => `${k} ${v}`)
          .join(' ') +
        ' ' +
        optionText(product),
      description: `${product.short_description ?? ''} ${product.long_description ?? ''}`,
    };
  }

  private score(product: ProductDetails, queryTokens: string[]): number {
    return keywordScore(this.searchableText(product), SEARCH_WEIGHTS, queryTokens, SYNONYMS);
  }

  private static softFilter(product: ProductDetails, filters: SearchFilters): boolean {
    if (filters.category && !(product.category ?? '').toLowerCase().includes(filters.category.toLowerCase())) return false;
    if (!Object.keys(filters.attributes).length) return true;
    const haystack =
      Object.entries(product.attributes)
        .filter(([k]) => !STAMPED_ATTRIBUTES.has(k))
        .map(([k, v]) => `${k}=${v}`.toLowerCase())
        .join(' ') + ` ${product.title.toLowerCase()} ${optionText(product).toLowerCase()}`;
    return Object.values(filters.attributes).every((value) => haystack.includes(String(value).toLowerCase()));
  }

  async searchProducts(_session: ShoppingSessionContext, query: string, filters: SearchFilters | undefined, limit: number): Promise<Product[]> {
    const ranked = rankProducts(this.products.values(), query, filters, limit, {
      score: (p, t) => this.score(p, t),
      hardFilter: withinPriceAndRating,
      softFilter: MockRetail.softFilter,
    });
    return ranked.map(summaryOf);
  }

  product(productId: string): ProductDetails | null {
    return findProduct(this.products, this.variants, productId);
  }

  async getProductDetails(_session: ShoppingSessionContext, productId: string): Promise<ProductDetails | null> {
    return this.product(productId);
  }

  /** A 90-day price series derived from the product id, ending at today's price. Read by the
   *  storefront's detail panel; the agent never sees it. */
  priceIntelligence(productId: string): Record<string, unknown> | null {
    const product = this.product(productId);
    if (!product || product.price <= 0) return null;
    const digest = createHash('sha256').update(productId).digest();
    const amplitude = product.price * (0.06 + (digest[0]! / 255) * 0.08);
    const phase = (digest[1]! / 255) * 2 * Math.PI;
    const drift = (digest[2]! / 255 - 0.5) * 0.5;
    const points = 13;
    const series: number[] = [];
    for (let i = 0; i < points; i += 1) {
      const wobble = Math.sin(phase + i * 1.1) + 0.4 * Math.sin(phase * 2 + i * 2.3);
      const trend = (drift * (i - points + 1)) / points;
      series.push(Math.round(Math.max(product.price + amplitude * (wobble / 1.4 + trend), 0.5) * 100) / 100);
    }
    series[series.length - 1] = product.price;
    const low = Math.min(...series);
    const high = Math.max(...series);
    let position: 'low' | 'typical' | 'high' = 'typical';
    if (high - low >= 0.01) {
      const ratio = (product.price - low) / (high - low);
      position = ratio <= 0.25 ? 'low' : ratio >= 0.75 ? 'high' : 'typical';
    }
    const verdict = {
      low: `$${product.price.toFixed(2)} is near this item's 90-day low`,
      typical: `$${product.price.toFixed(2)} is this item's typical price`,
      high: `$${product.price.toFixed(2)} is above this item's typical price`,
    }[position];
    return { days: 90, series, low, high, position, verdict: `${verdict} (90-day range $${Math.round(low)}–$${Math.round(high)})` };
  }

  reviewAspects(productId: string): Record<string, unknown> | null {
    const product = this.listingOf(productId);
    if (!product || !product.review_count || product.review_count < 25) return null;
    const digest = createHash('sha256').update(`aspects:${product.product_id}`).digest();
    const names = ASPECTS_BY_CATEGORY[product.category ?? ''] ?? ASPECTS_FALLBACK;
    const count = names.length < 4 || digest[0]! % 2 === 0 ? 3 : 4;
    const rating = product.rating ?? 4.2;
    const mentionShare = 0.32 + (digest[1]! / 255) * 0.2;
    const aspects = names.slice(0, count).map((name, i) => {
      const jitter = (digest[2 + i]! / 255 - 0.5) * 14;
      const positivePct = Math.round(Math.min(97, Math.max(45, rating * 20 - 4 + jitter - i * 3)));
      const share = mentionShare * (i === 0 ? 0.45 : 0.55 / Math.max(count - 1, 1));
      const floor = Math.min(12, Math.floor(product.review_count! / (count + 1)));
      const mentions = Math.max(Math.floor(product.review_count! * share), floor, 1);
      return { name, positive_pct: positivePct, mentions };
    });
    return { review_count: product.review_count, aspects };
  }

  async getCart(session: ShoppingSessionContext): Promise<Cart> {
    return this.carts.cart(session.sessionId);
  }

  async addToCart(session: ShoppingSessionContext, productId: string, quantity: number): Promise<Cart> {
    const product = this.product(productId);
    if (!product || hasOptions(product)) throw new Error(`unknown or family product ${productId}`);
    if (!product.in_stock) throw new Unavailable(unavailableDetail(product, this.listingOf(productId)));
    const existing = this.carts.linesOf(session.sessionId).get(productId);
    return this.carts.put(session.sessionId, product, quantity + (existing?.quantity ?? 0));
  }

  async updateCartItem(session: ShoppingSessionContext, productId: string, quantity: number): Promise<Cart> {
    return this.carts.setQuantity(session.sessionId, productId, quantity);
  }

  async removeFromCart(session: ShoppingSessionContext, productId: string): Promise<Cart> {
    return this.carts.remove(session.sessionId, productId);
  }

  resetSession(sessionId: string): void {
    this.carts.reset(sessionId);
  }

  async getPreferences(session: ShoppingSessionContext): Promise<UserPreferences> {
    return preferencesOf(this.users, session.userId);
  }

  async getOrders(session: ShoppingSessionContext, limit: number): Promise<Order[]> {
    return ordersFor(this.orders, session.userId, limit);
  }

  async getOrder(session: ShoppingSessionContext, orderId: string): Promise<Order | null> {
    return findOrder(this.orders, session.userId, orderId);
  }

  recentOrders(limit = 6): Order[] {
    return newestOrders(this.orders, limit);
  }

  async searchPolicies(_session: ShoppingSessionContext, query: string): Promise<Policy[]> {
    return searchHelp(this.policies, query);
  }

  /** Two hours of preparation from now (or from opening), promised as the top of an hour inside
   *  store hours, otherwise tomorrow morning. */
  private static pickupEta(now: Date): string {
    const opens = new Date(now);
    opens.setHours(STORE_OPENS, 0, 0, 0);
    let ready = new Date(Math.max(now.getTime(), opens.getTime()) + 2 * 3_600_000);
    if (ready.getMinutes() || ready.getSeconds() || ready.getMilliseconds()) {
      ready.setMinutes(0, 0, 0);
      ready = new Date(ready.getTime() + 3_600_000);
    }
    if (ready.getDate() !== now.getDate() || ready.getHours() > STORE_CLOSES) return 'tomorrow morning';
    const hour12 = ready.getHours() % 12 || 12;
    return `today by ${hour12} ${ready.getHours() < 12 ? 'AM' : 'PM'}`;
  }

  async getFulfillmentOptions(session: ShoppingSessionContext, productIds: string[]): Promise<FulfillmentOption[]> {
    const prefs = await this.getPreferences(session);
    const location = prefs.default_location ?? 'your area';
    const quoted = productIds.map((id) => this.product(id)).filter((p): p is ProductDetails => Boolean(p));
    const standard = quoted.reduce((sum, p) => sum + p.price, 0) > FREE_SHIPPING_OVER ? { ...STANDARD_SHIPPING, fee: 0 } : STANDARD_SHIPPING;
    const options: FulfillmentOption[] = [
      standard,
      EXPRESS_SHIPPING,
      { method: 'pickup', eta: MockRetail.pickupEta(new Date()), fee: 0, location: `ACME ${location}` },
    ];
    if (quoted.some((p) => FREIGHT_CATEGORIES.has(p.category ?? '') && p.price > FREIGHT_PRICE_FLOOR)) options.push(FREIGHT_SHIPPING);
    return options;
  }
}
