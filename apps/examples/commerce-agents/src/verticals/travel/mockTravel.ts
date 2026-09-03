// The travel example's StorefrontBackend over the fixtures in data/. Stays, flights, and
// experiences are ordinary products whose availability window lives in their attributes; a
// `travel_date` attribute filter is enforced as availability, and dated search results are
// quotes carrying cancellation, rate-flex, and remaining-room details. Availability windows
// and the occupancy calendar move forward by whole weeks from each fixture's
// `dates_anchored_to`, so dated searches stay answerable after authoring.

import { addDays, isoDate, parseIsoDate, utcToday } from '../../common/types.js';
import {
  SessionCarts,
  anchoredShift,
  findOrder,
  findProduct,
  keywordScore,
  loadCatalog,
  loadJson,
  loadOrders,
  loadPolicies,
  loadUsers,
  matchesAttributeFilters,
  newestOrders,
  ordersFor,
  preferencesOf,
  rankProducts,
  searchHelp,
  shiftDay,
  verticalDataDir,
  withinPriceAndRating,
  type OwnedOrder,
} from '../../demo/fixtures.js';
import type { DemoStorefront } from '../../demo/host.js';
import {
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

export const DATA_DIR = verticalDataDir('travel');

const TRAVEL_DATE = 'travel_date';
const SEARCH_WEIGHTS = { title: 3.0, cities: 2.5, brand: 2.0, category: 2.0, attributes: 1.5, description: 1.0 };
const SYNONYMS: Record<string, string[]> = {
  hotel: ['stay', 'guesthouse', 'inn', 'lodge', 'riad'],
  hostel: ['guesthouse', 'stay'],
  accommodation: ['stay', 'hotel'],
  lodging: ['stay', 'hotel'],
  room: ['stay', 'suite'],
  fly: ['flight'],
  plane: ['flight'],
  airfare: ['flight', 'fare'],
  tour: ['experience', 'walk', 'trip'],
  activity: ['experience', 'tour'],
  excursion: ['experience', 'tour', 'trip'],
  cancellation: ['refundable'],
  cancellable: ['refundable'],
  aurora: ['northern', 'light'],
};

// Rate seasonality by weekday, Monday first. The chosen date's own cell always shows the
// catalog price, so the flex strip never contradicts the card it decorates.
const WEEKDAY_RATE_FACTORS = [0.94, 0.92, 0.93, 0.9, 1.08, 1.12, 0.98];
const SCARCITY_MAX_UNITS = 3;

/** Python's weekday(): Monday is 0. */
function weekday(date: Date): number {
  return (date.getUTCDay() + 6) % 7;
}

function travelDateOf(filters: SearchFilters): Date | null {
  const raw = filters.attributes[TRAVEL_DATE];
  return raw ? parseIsoDate(raw) : null;
}

function availableOn(product: ProductDetails, travelDate: Date): boolean {
  const first = parseIsoDate(product.attributes.availability_from ?? '');
  const last = parseIsoDate(product.attributes.availability_to ?? '');
  if (!first || !last) return true;
  return first <= travelDate && travelDate <= last;
}

export function shiftAvailability(products: Map<string, ProductDetails>, shiftMs: number): void {
  if (!shiftMs) return;
  for (const product of products.values()) {
    for (const key of ['availability_from', 'availability_to']) {
      const day = product.attributes[key];
      if (day) product.attributes[key] = shiftDay(day, shiftMs);
    }
  }
}

export interface OccupancyWeek {
  week_start: string;
  occupancy_pct: number;
  midweek_occupancy_pct: number;
  weekend_occupancy_pct: number;
  on_the_books_pace_pct: number;
}

export interface OccupancyListing {
  listing_id: string;
  rooms: number;
  bookings_last_30d: number;
  weeks: OccupancyWeek[];
}

export interface OccupancyFixture {
  supplier?: string;
  window?: { from?: string; to?: string };
  today?: Record<string, Array<{ listing_id: string; count: number }>>;
  listings: OccupancyListing[];
}

/** `merchant_occupancy.json` with its window and every `week_start` moved forward by the
 *  whole weeks from its `dates_anchored_to` to `today`. */
export function loadOccupancy(dataDir: string, today?: Date): OccupancyFixture {
  let raw: Record<string, unknown>;
  try {
    raw = loadJson(dataDir, 'merchant_occupancy.json');
  } catch {
    return { listings: [] };
  }
  const shift = anchoredShift(raw, today);
  const occupancy = raw as unknown as OccupancyFixture;
  if (shift) {
    const window = occupancy.window ?? {};
    for (const key of ['from', 'to'] as const) if (window[key]) window[key] = shiftDay(window[key]!, shift);
    for (const listing of occupancy.listings ?? []) {
      for (const week of listing.weeks ?? []) if (week.week_start) week.week_start = shiftDay(week.week_start, shift);
    }
  }
  occupancy.listings ??= [];
  return occupancy;
}

function rateJitter(productId: string, night: Date): number {
  // CRC rather than a hash: the strip must paint the same way on every boot.
  const seed = Bun.hash.crc32(`${productId}:${isoDate(night)}`);
  return ((seed % 61) - 30) / 1000;
}

/** The free-cancellation cutoff data/policies.json states: 24 hours before a flight, 48 hours
 *  before a stay or experience. */
export function cancellationDeadline(category: string | undefined, start: Date): string {
  return isoDate(addDays(start, category === 'flights' ? -1 : -2));
}

export interface TripPlan {
  trip_nights: number | null;
  stay_nights: Record<string, number>;
}

export class MockTravel implements DemoStorefront {
  readonly today: Date;
  readonly storeName: string;
  readonly products: Map<string, ProductDetails>;
  readonly variants: Map<string, ProductDetails>;
  private readonly users: Map<string, UserPreferences>;
  private readonly orders: OwnedOrder[];
  private readonly policies: Policy[];
  private readonly occupancy = new Map<string, OccupancyListing>();
  private readonly carts = new SessionCarts();
  private readonly tripPlans = new Map<string, TripPlan>();

  constructor(dataDir: string = DATA_DIR, today?: Date) {
    this.today = today ?? utcToday();
    const catalog = loadCatalog(dataDir);
    this.products = catalog.listings;
    this.variants = catalog.variants;
    this.storeName = String(catalog.raw.store_name ?? 'the store');
    const shift = anchoredShift(catalog.raw, this.today);
    shiftAvailability(this.products, shift);
    shiftAvailability(this.variants, shift);
    this.users = loadUsers(dataDir);
    this.orders = loadOrders(dataDir);
    this.policies = loadPolicies(dataDir);
    for (const row of loadOccupancy(dataDir, this.today).listings) this.occupancy.set(row.listing_id, row);
  }

  private searchableText(product: ProductDetails): Record<string, string> {
    return {
      title: product.title,
      cities: ['city', 'origin_city', 'destination_city'].map((key) => product.attributes[key] ?? '').join(' '),
      brand: product.brand ?? '',
      category: product.category ?? '',
      attributes: Object.entries(product.attributes)
        .map(([k, v]) => `${k} ${v}`)
        .join(' '),
      description: `${product.short_description ?? ''} ${product.long_description ?? ''}`,
    };
  }

  private static hardFilter(product: ProductDetails, filters: SearchFilters): boolean {
    if (!withinPriceAndRating(product, filters)) return false;
    const travelDate = travelDateOf(filters);
    return travelDate === null || availableOn(product, travelDate);
  }

  async searchProducts(_session: ShoppingSessionContext, query: string, filters: SearchFilters | undefined, limit: number): Promise<Product[]> {
    const ranked = rankProducts(this.products.values(), query, filters, limit, {
      score: (p, t) => keywordScore(this.searchableText(p), SEARCH_WEIGHTS, t, SYNONYMS),
      hardFilter: MockTravel.hardFilter,
      softFilter: (p, f) => matchesAttributeFilters(p, f, new Set([TRAVEL_DATE])),
    });
    const results = ranked.map(summaryOf);
    const travelDate = filters ? travelDateOf(filters) : null;
    if (travelDate) for (const product of results) this.quoteForDate(product, travelDate);
    return results;
  }

  /** Turn a dated result into a quote: the concrete cancellation cutoff, and for stays the
   *  rate strip around the date and any tight room count. */
  private quoteForDate(product: Product, travelDate: Date): void {
    if (product.attributes.refundable === 'yes') product.attributes.free_cancellation_until = cancellationDeadline(product.category, travelDate);
    const flex = this.dateFlexStrip(product.product_id, travelDate);
    if (flex) product.attributes.date_flex = flex;
    const left = this.unitsLeftOn(product.product_id, travelDate);
    if (left !== null && left >= 1 && left <= SCARCITY_MAX_UNITS) product.attributes.units_left_for_dates = String(left);
  }

  /** Nightly rates for the three nights either side of `chosen`, as the string the card parses
   *  (`2026-10-14:189|2026-10-15*:214|...`, `*` marking the chosen night). */
  dateFlexStrip(productId: string, chosen: Date): string | null {
    const product = this.products.get(productId);
    if (!product || product.attributes.price_unit !== 'per_night') return null;
    const chosenFactor = WEEKDAY_RATE_FACTORS[weekday(chosen)]!;
    const cells: string[] = [];
    for (let offset = -3; offset <= 3; offset += 1) {
      const night = addDays(chosen, offset);
      if (!availableOn(product, night)) continue;
      const rate =
        offset === 0
          ? Math.round(product.price)
          : Math.round(product.price * (WEEKDAY_RATE_FACTORS[weekday(night)]! / chosenFactor) * (1 + rateJitter(productId, night)));
      cells.push(`${isoDate(night)}${offset === 0 ? '*' : ''}:${rate}`);
    }
    return cells.length >= 3 ? cells.join('|') : null;
  }

  /** Rooms unbooked on `night` per the occupancy fixture, or null when the listing has no series. */
  unitsLeftOn(productId: string, night: Date): number | null {
    const listing = this.occupancy.get(productId);
    const rooms = listing?.rooms ?? 0;
    if (rooms <= 0) return null;
    for (const week of listing!.weeks) {
      const weekStart = parseIsoDate(week.week_start);
      if (!weekStart) continue;
      if (weekStart <= night && night < addDays(weekStart, 7)) {
        const pct = weekday(night) === 4 || weekday(night) === 5 ? week.weekend_occupancy_pct : week.midweek_occupancy_pct;
        return pct == null ? null : rooms - Math.floor((rooms * pct) / 100);
      }
    }
    return null;
  }

  product(productId: string): ProductDetails | null {
    return findProduct(this.products, this.variants, productId);
  }

  async getProductDetails(_session: ShoppingSessionContext, productId: string): Promise<ProductDetails | null> {
    return this.product(productId);
  }

  noteTripPlan(sessionId: string, plan: TripPlan): void {
    this.tripPlans.set(sessionId, plan);
  }

  async getCart(session: ShoppingSessionContext): Promise<Cart> {
    return this.carts.cart(session.sessionId);
  }

  async addToCart(session: ShoppingSessionContext, productId: string, quantity: number): Promise<Cart> {
    const product = this.products.get(productId);
    if (!product) throw new Error(`unknown product ${productId}`);
    const existing = this.carts.linesOf(session.sessionId).get(productId);
    const plan = this.tripPlans.get(session.sessionId);
    // A first, unit-quantity add of a nightly-rated stay books the planned nights.
    let wanted = quantity;
    if (plan && quantity === 1 && !existing && product.attributes.price_unit === 'per_night') {
      wanted = plan.stay_nights[productId] || plan.trip_nights || quantity;
    }
    return this.carts.put(session.sessionId, product, wanted + (existing?.quantity ?? 0));
  }

  async updateCartItem(session: ShoppingSessionContext, productId: string, quantity: number): Promise<Cart> {
    return this.carts.setQuantity(session.sessionId, productId, quantity);
  }

  async removeFromCart(session: ShoppingSessionContext, productId: string): Promise<Cart> {
    return this.carts.remove(session.sessionId, productId);
  }

  resetSession(sessionId: string): void {
    this.carts.reset(sessionId);
    this.tripPlans.delete(sessionId);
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

  /** How the confirmation reaches the traveler; nothing is shipped. */
  async getFulfillmentOptions(_session: ShoppingSessionContext, productIds: string[]): Promise<FulfillmentOption[]> {
    const categories = new Set(productIds.map((id) => this.products.get(id)?.category).filter(Boolean));
    const options: FulfillmentOption[] = [
      { method: 'delivery', eta: 'instant e-confirmation; booking details arrive by email within minutes', fee: 0 },
    ];
    if (categories.has('flights')) options.push({ method: 'delivery', eta: 'e-tickets issued within 2 hours; check-in opens 24 hours before departure', fee: 0 });
    if (categories.has('experiences')) {
      options.push({ method: 'pickup', eta: 'meeting point pinned in the confirmation email the day before', fee: 0, location: 'activity start point' });
    }
    return options;
  }
}
