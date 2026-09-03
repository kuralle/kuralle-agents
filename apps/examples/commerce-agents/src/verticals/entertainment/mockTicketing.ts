// The entertainment example's StorefrontBackend: the ticketing engine mapped onto the
// interface. A cart line is a timed hold, every catalog read carries the live remaining count
// and the labels derived from it, resale listings carry a value score computed here, and the
// disclosure is the fee itemization from the catalog.

import { outcomeError, type ToolOutcome } from '../../common/outcome.js';
import { addDays, isoDate, parseIsoDate, utcToday } from '../../common/types.js';
import {
  anchoredShift,
  cartLine,
  findById,
  findOrder,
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
  verticalDataDir,
  withinPriceAndRating,
  type OwnedOrder,
} from '../../demo/fixtures.js';
import type { DemoStorefront } from '../../demo/host.js';
import { STOREFRONT_FENCE } from '../../shopping/fencing.js';
import {
  summaryOf,
  type Cart,
  type Disclosure,
  type DisclosureRow,
  type FulfillmentOption,
  type Order,
  type Policy,
  type Product,
  type ProductDetails,
  type SearchFilters,
  type ShoppingSessionContext,
  type UserPreferences,
} from '../../shopping/types.js';
import { HOLD_TTL_S, OFFER_CLAIM_WINDOW_S, TicketingEngine, TicketingError, type Ticket } from './ticketing.js';

export const DATA_DIR = verticalDataDir('entertainment');

const SELLING_FAST_FLOOR = 12;
const MIN_QUANTITY = 'min_quantity';
const SEARCH_WEIGHTS = { title: 3.0, brand: 2.5, category: 2.0, attributes: 1.5, description: 1.0 };
const VALUE_LADDER: Array<[number, number]> = [
  [0.8, 10],
  [0.9, 9],
  [1.0, 8],
  [1.1, 6],
  [1.2, 5],
  [1.3, 4],
  [1.45, 3],
  [1.65, 2],
];
const SYNONYMS: Record<string, string[]> = {
  concert: ['tour', 'show', 'tickets'],
  show: ['tour', 'tickets'],
  gig: ['tour', 'show'],
  band: ['tour', 'indie', 'pop'],
  music: ['tour', 'indie', 'pop', 'orchestral'],
  comedy: ['doe', 'taping'],
  comedian: ['comedy', 'doe'],
  standup: ['comedy', 'doe'],
  symphony: ['philharmonic', 'orchestral', 'opener'],
  orchestra: ['philharmonic', 'orchestral'],
  classical: ['philharmonic', 'orchestral'],
  outdoor: ['amphitheater', 'terrace'],
  seat: ['reserved', 'bowl', 'balcony', 'orchestra'],
  seats: ['reserved', 'bowl', 'balcony', 'orchestra'],
  standing: ['pit', 'floor', 'general'],
  floor: ['pit', 'general'],
  cheap: ['terrace', 'balcony'],
  cheapest: ['terrace', 'balcony'],
  front: ['pit', 'rail'],
  resale: ['fan', 'listing'],
  soldout: ['waitlist'],
  waitlist: ['sold'],
  tonight: ['aug', 'sep', 'oct'],
  weekend: ['fri', 'sat'],
  friday: ['fri'],
  saturday: ['sat'],
};
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function minQuantity(filters: SearchFilters): number | null {
  const raw = String(filters.attributes[MIN_QUANTITY] ?? '').trim();
  const n = parseInt(raw, 10);
  return raw && Number.isFinite(n) ? n : null;
}

/** The date as the titles carry it: `Fri Aug 14`. */
function dateText(day: Date): string {
  return `${DAY_NAMES[day.getUTCDay()]} ${MONTH_NAMES[day.getUTCMonth()]} ${day.getUTCDate()}`;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** One pass over the text, so a label is not moved twice and not matched inside a longer one. */
export function redater(replacements: Record<string, string>): (text: string) => string {
  const keys = Object.keys(replacements);
  if (!keys.length) return (text) => text;
  const pattern = new RegExp(`(?:${keys.map(escapeRegExp).join('|')})(?!\\d)`, 'g');
  return (text) => text.replace(pattern, (match) => replacements[match]!);
}

/** Move every event forward by the whole weeks from the catalog's `dates_anchored_to` to
 *  today, in place: `attributes.event_date` and the date text in the title. */
export function shiftEventDates(raw: Record<string, unknown>, products: Iterable<ProductDetails>, today: Date): { shift: number; redate: (text: string) => string } {
  const shift = anchoredShift(raw, today);
  if (!shift) return { shift, redate: (text) => text };
  const replacements: Record<string, string> = {};
  for (const product of products) {
    const authored = product.attributes.event_date;
    const parsed = authored ? parseIsoDate(authored) : null;
    if (!parsed) continue;
    const moved = new Date(parsed.getTime() + shift);
    product.attributes.event_date = isoDate(moved);
    const oldText = dateText(parsed);
    const newText = dateText(moved);
    replacements[oldText] = newText;
    product.title = product.title.replace(oldText, newText);
  }
  return { shift, redate: redater(replacements) };
}

/** The engine enforces hold limits, expiry, and inventory and raises `TicketingError` with a
 *  message written for the caller; relay it so the model says what stands in the way. */
export function ticketingDomainError(error: unknown): ToolOutcome | null {
  if (error instanceof TicketingError) {
    return outcomeError(`Nothing changed: ${STOREFRONT_FENCE.sanitizeText(error.message, 200)}. Tell the fan and offer what fits the rule.`);
  }
  return null;
}

export class MockTicketing implements DemoStorefront {
  readonly storeName: string;
  readonly products: Map<string, ProductDetails>;
  readonly venues: Map<string, Record<string, unknown>>;
  readonly engine: TicketingEngine;
  readonly calendarShift: number;
  private readonly users: Map<string, UserPreferences>;
  private readonly orders: OwnedOrder[];
  private readonly policies: Policy[];

  constructor(dataDir: string = DATA_DIR, now?: () => Date) {
    const catalog = loadCatalog(dataDir);
    const today = now ? new Date(`${isoDate(now())}T00:00:00Z`) : utcToday();
    const { shift, redate } = shiftEventDates(catalog.raw, catalog.listings.values(), today);
    this.calendarShift = shift;
    this.storeName = String(catalog.raw.store_name ?? 'the box office');
    this.products = catalog.listings;
    this.users = loadUsers(dataDir);
    this.orders = loadOrders(dataDir);
    for (const { order } of this.orders) for (const item of order.items) item.title = redate(item.title);
    this.policies = loadPolicies(dataDir);
    const inventory: Record<string, { capacity: number; sold: number; waitlist_sim?: number }> = {};
    for (const row of loadJson(dataDir, 'inventory.json').inventory as Array<Record<string, number | string>>) {
      inventory[String(row.product_id)] = { capacity: Number(row.capacity), sold: Number(row.sold), waitlist_sim: Number(row.waitlist_sim ?? 0) };
    }
    const tickets = (loadJson(dataDir, 'tickets.json').tickets as Ticket[]).map((t) => ({ ...t }));
    this.venues = new Map((loadJson(dataDir, 'venues.json').venues as Array<Record<string, unknown>>).map((v) => [String(v.venue_id), v]));
    const waitlistSeed: Record<string, number> = {};
    for (const [pid, row] of Object.entries(inventory)) if ((row.waitlist_sim ?? 0) > 0) waitlistSeed[pid] = row.waitlist_sim!;
    this.engine = new TicketingEngine({
      inventory,
      tickets,
      eventOf: (pid) => this.eventOf(pid),
      soldTogetherOf: (pid) => this.soldTogetherOf(pid),
      waitlistSeed,
      now,
    });
  }

  eventOf(productId: string): string {
    return this.products.get(productId)?.attributes.event_id ?? productId;
  }

  private soldTogetherOf(productId: string): number {
    const raw = this.products.get(productId)?.attributes.sold_together ?? '1';
    const n = parseInt(raw, 10);
    return Number.isFinite(n) ? Math.max(1, n) : 1;
  }

  // ------------------------------------------------------------------
  // Live state
  // ------------------------------------------------------------------

  /** A resale listing's (score, verdict, delta versus the box office). */
  valueScore(listing: ProductDetails): { score: number; verdict: string; vsFace: string } | null {
    const primaryId = listing.attributes.resale_of;
    const primary = primaryId ? this.products.get(primaryId) : undefined;
    if (!primary || primary.price <= 0) return null;
    const ratio = listing.price / primary.price;
    let score = VALUE_LADDER.find(([ceiling]) => ratio <= ceiling)?.[1] ?? 1;
    if (this.engine.remaining(primary.product_id) === 0) score = Math.min(10, score + 1);
    const verdict = score >= 8 ? 'green' : score >= 5 ? 'amber' : 'red';
    const delta = Math.round((ratio - 1) * 100);
    return { score, verdict, vsFace: `${delta >= 0 ? '+' : ''}${delta}%` };
  }

  private withLiveState(product: ProductDetails): ProductDetails {
    const remaining = this.engine.remaining(product.product_id);
    const capacity = this.engine.capacity(product.product_id);
    const attributes: Record<string, string> = { ...product.attributes, tickets_remaining: String(remaining) };
    const labels = product.labels.filter((l) => !l.startsWith('Selling fast') && !l.startsWith('Sold out'));
    if (remaining === 0) labels.unshift('Sold out, waitlist open');
    else if (remaining <= Math.max(SELLING_FAST_FLOOR, Math.floor(capacity / 50))) labels.unshift(`Selling fast, ${remaining} left`);
    if (product.category === 'resale') {
      const scored = this.valueScore(product);
      if (scored) {
        const primary = this.products.get(product.attributes.resale_of!)!;
        attributes.value_score = String(scored.score);
        attributes.value_verdict = scored.verdict;
        attributes.vs_box_office = scored.vsFace;
        attributes.box_office_all_in_usd = primary.price.toFixed(2);
      }
    }
    return { ...product, attributes, labels, in_stock: remaining > 0 };
  }

  // ------------------------------------------------------------------
  // Catalog
  // ------------------------------------------------------------------

  private searchableText(product: ProductDetails): Record<string, string> {
    return {
      title: product.title,
      brand: product.brand ?? '',
      category: product.category ?? '',
      attributes: Object.entries(product.attributes)
        .map(([k, v]) => `${k} ${v}`)
        .join(' '),
      description: `${product.short_description ?? ''} ${product.long_description ?? ''}`,
    };
  }

  async searchProducts(_session: ShoppingSessionContext, query: string, filters: SearchFilters | undefined, limit: number): Promise<Product[]> {
    const ranked = rankProducts(this.products.values(), query, filters, limit, {
      score: (p, t) => keywordScore(this.searchableText(p), SEARCH_WEIGHTS, t, SYNONYMS),
      hardFilter: (p, f) => {
        if (!withinPriceAndRating(p, f)) return false;
        const need = minQuantity(f);
        return need === null || this.engine.remaining(p.product_id) >= need;
      },
      softFilter: (p, f) => matchesAttributeFilters(p, f, new Set([MIN_QUANTITY])),
      relevanceTiebreak: (p) => p.price,
    });
    return ranked.map((p) => summaryOf(this.withLiveState(p)));
  }

  getLiveProduct(productId: string): ProductDetails | null {
    const resolved = findById(this.products, productId);
    return resolved ? this.withLiveState(this.products.get(resolved)!) : null;
  }

  product(productId: string): ProductDetails | null {
    return this.getLiveProduct(productId);
  }

  async getProductDetails(_session: ShoppingSessionContext, productId: string): Promise<ProductDetails | null> {
    return this.getLiveProduct(productId);
  }

  // ------------------------------------------------------------------
  // Cart: a view of the session's live holds
  // ------------------------------------------------------------------

  async getCart(session: ShoppingSessionContext): Promise<Cart> {
    const items = this.engine
      .holdsForSession(session.sessionId)
      .map((hold) => {
        const product = this.products.get(hold.product_id);
        return product ? cartLine(product, hold.quantity) : null;
      })
      .filter((line): line is NonNullable<typeof line> => line !== null);
    return { items, currency: 'USD' };
  }

  async addToCart(session: ShoppingSessionContext, productId: string, quantity: number): Promise<Cart> {
    this.engine.createHold(session.sessionId, session.userId, productId, quantity);
    return this.getCart(session);
  }

  async updateCartItem(session: ShoppingSessionContext, productId: string, quantity: number): Promise<Cart> {
    this.engine.setHoldQuantity(session.sessionId, productId, quantity);
    return this.getCart(session);
  }

  async removeFromCart(session: ShoppingSessionContext, productId: string): Promise<Cart> {
    this.engine.releaseHold(session.sessionId, productId);
    return this.getCart(session);
  }

  resetSession(sessionId: string): void {
    this.engine.releaseSession(sessionId);
  }

  // ------------------------------------------------------------------
  // Fan, wallet, disclosures, orders, help content, fulfillment
  // ------------------------------------------------------------------

  async getPreferences(session: ShoppingSessionContext): Promise<UserPreferences> {
    return preferencesOf(this.users, session.userId);
  }

  /** The fan's wallet, holds, waitlist positions, open offers, and pending transfers. */
  async getAccountContext(session: ShoppingSessionContext): Promise<Record<string, unknown> | null> {
    const engine = this.engine;
    const tickets = engine.ticketsFor(session.userId);
    if (!tickets.length && !this.users.has(session.userId)) return null;
    return {
      wallet: {
        upcoming_tickets: tickets
          .filter((t) => this.products.has(t.product_id))
          .map((t) => {
            const attributes = this.products.get(t.product_id)!.attributes;
            return { ticket_id: t.ticket_id, event: attributes.event_name ?? t.product_id, date: attributes.event_date, tier: attributes.tier, seat: t.seat, status: t.status };
          }),
      },
      active_holds: engine.holdsForUser(session.userId).map((h) => ({ hold_id: h.hold_id, product_id: h.product_id, quantity: h.quantity, seconds_remaining: engine.secondsUntil(h.expires_at) })),
      hold_policy: { hold_minutes: HOLD_TTL_S / 60, never_charged_until_checkout: true },
      waitlist_entries: engine.waitlistEntriesFor(session.userId),
      open_return_offers: engine.offersFor(session.userId).map((o) => ({ offer_id: o.offer_id, product_id: o.product_id, quantity: o.quantity, claim_window_seconds_remaining: engine.secondsUntil(o.expires_at) })),
      offer_claim_window_minutes: OFFER_CLAIM_WINDOW_S / 60,
      pending_transfers: engine
        .transfersFor(session.userId)
        .filter((t) => t.status === 'pending')
        .map((t) => ({ transfer_id: t.transfer_id, ticket_ids: t.ticket_ids, recipient: t.recipient, status: t.status })),
    };
  }

  /** The all-in price itemized from the catalog's fee attributes, plus live availability. */
  async getDisclosure(_session: ShoppingSessionContext, productId: string): Promise<Disclosure | null> {
    const product = this.products.get(productId);
    if (!product || (product.category !== 'tickets' && product.category !== 'resale')) return null;
    const attrs = product.attributes;
    const money = (key: string) => `$${Number(attrs[key]).toFixed(2)}`;
    const rows: DisclosureRow[] = [{ label: 'All-in price', value: `$${product.price.toFixed(2)}`, note: 'per ticket; what you actually pay, no fees added later' }];
    if ('face_price_usd' in attrs) rows.push({ label: 'Face value', value: money('face_price_usd') });
    else if ('seller_price_usd' in attrs) rows.push({ label: 'Seller price', value: money('seller_price_usd'), note: "the fan seller's asking price for this listing" });
    if ('service_fee_usd' in attrs) {
      rows.push(
        { label: 'Service fee', value: money('service_fee_usd') },
        { label: 'Facility fee', value: money('facility_fee_usd') },
        { label: 'Order processing', value: money('processing_fee_usd'), note: 'per ticket in this demo catalog' },
      );
    }
    if (product.category === 'resale') {
      const scored = this.valueScore(product);
      const primary = this.products.get(attrs.resale_of ?? '');
      if (primary) {
        rows.push({
          label: 'Box-office all-in price',
          value: `$${primary.price.toFixed(2)}`,
          note: `same tier, sold by the venue${this.engine.remaining(primary.product_id) === 0 ? ', currently sold out' : ''}`,
        });
      }
      if (scored) rows.push({ label: 'Value score', value: `${scored.score}/10 (${scored.verdict})`, note: `listing is ${scored.vsFace} vs the box-office all-in price` });
    }
    rows.push(
      { label: 'Hold policy', value: `${HOLD_TTL_S / 60}-minute hold, then tickets return to sale`, note: 'nothing is charged until you complete purchase' },
      { label: 'Delivery', value: 'mobile ticket, rotating barcode' },
    );
    return {
      title: `${product.title}: price and terms`,
      product_id: product.product_id,
      rows,
      sources: ['all-in-pricing', 'ticket-holds', product.category === 'resale' ? 'resale-value-scores' : 'mobile-entry', 'refunds-event-changes'],
      footnotes: ['All prices are all-in: face value plus every fee, itemized above.', 'Availability counts are live inventory numbers, never marketing copy.'],
    };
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

  async getFulfillmentOptions(): Promise<FulfillmentOption[]> {
    return [
      { method: 'delivery', eta: 'instant; mobile tickets land in your ACME Tickets wallet at purchase', fee: 0 },
      { method: 'pickup', eta: 'will-call at the venue box office from 2 hours before doors (photo ID)', fee: 0, location: 'venue box office' },
    ];
  }
}

export { addDays };
