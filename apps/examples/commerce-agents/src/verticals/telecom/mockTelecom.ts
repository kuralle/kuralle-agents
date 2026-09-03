// The telecom example's StorefrontBackend over the fixtures in data/. Plans, devices, home
// internet, and add-ons are ordinary products; a `min_data_gb` attribute filter is enforced as
// a hard constraint. On top of the interface it computes the account context (contract clock,
// upgrade eligibility, trade-in estimate, bill) and the plan disclosures from seeded billing
// state, and it holds the one-plan, one-internet-service cart rule.

import { addDays, isoDate } from '../../common/types.js';
import {
  SessionCarts,
  findOrder,
  findProduct,
  keywordScore,
  loadCatalog,
  loadOrders,
  loadPolicies,
  loadUsers,
  matchesAttributeFilters,
  newestOrders,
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

export const DATA_DIR = verticalDataDir('telecom');

// A customer has one line in each of these categories: adding another replaces it.
const SINGLE_LINE_CATEGORIES = new Set(['plans', 'home-internet']);
const MIN_DATA_GB = 'min_data_gb';

// Figures the policies in data/policies.json state, held once so the account context and the
// policy text agree.
const TRADE_IN_CREDITS: Record<string, number> = { A: 350, B: 200, C: 80 };
const EARLY_UPGRADE_MONTH = 22;
export const CONTRACT_MONTHS = 24;
const TRADE_IN_QUOTE_DAYS = 30;
const NETWORK_SURCHARGE_USD = 1.45;
const TOP_UP_PRODUCT_ID = 'AM-ADD-401';

const SEARCH_WEIGHTS = { title: 3.0, brand: 2.0, category: 2.5, attributes: 1.5, description: 1.0 };
const SYNONYMS: Record<string, string[]> = {
  phone: ['device', 'flip', 'smartphone'],
  cell: ['phone', 'device'],
  cellphone: ['phone', 'device'],
  mobile: ['plan', 'phone'],
  smartphone: ['phone', 'device'],
  internet: ['fiber', 'home'],
  wifi: ['fiber', 'internet', 'mesh'],
  broadband: ['fiber', 'internet'],
  upgrade: ['device', 'phone', 'flip'],
  tradein: ['trade'],
  esim: ['plan', 'line'],
  sim: ['plan', 'line'],
  roaming: ['roaming', 'day', 'pass'],
  abroad: ['roaming', 'pass', 'day'],
  travel: ['roaming', 'pass', 'day'],
  family: ['line', 'extra'],
  kid: ['line', 'phone'],
  tablet: ['tablet'],
  watch: ['smartwatch'],
  overage: ['top', 'up', 'data'],
  tether: ['hotspot'],
  tethering: ['hotspot'],
  stream: ['streaming', 'video'],
  gig: ['fiber', 'gbps'],
};

function minDataGb(filters: SearchFilters): number | null {
  const raw = String(filters.attributes[MIN_DATA_GB] ?? '').trim();
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

function meetsDataNeed(product: ProductDetails, needGb: number): boolean {
  const allowance = product.attributes.data_allowance_gb;
  if (allowance === undefined) return true;
  if (allowance.trim().toLowerCase() === 'unlimited') return true;
  const value = Number(allowance);
  return Number.isFinite(value) ? value >= needGb : true;
}

function monthsBetween(start: Date, on: Date): number {
  let months = (on.getUTCFullYear() - start.getUTCFullYear()) * 12 + (on.getUTCMonth() - start.getUTCMonth());
  if (on.getUTCDate() < start.getUTCDate()) months -= 1;
  return Math.max(months, 0);
}

function addMonths(start: Date, months: number): Date {
  const year = start.getUTCFullYear() + Math.floor((start.getUTCMonth() + months) / 12);
  const month = (((start.getUTCMonth() + months) % 12) + 12) % 12;
  return new Date(Date.UTC(year, month, Math.min(start.getUTCDate(), 28)));
}

function today(): Date {
  return new Date(`${isoDate(new Date())}T00:00:00Z`);
}

/** Cents, rounded half up as the catalog's own installment strings are. */
export function installmentOf(price: number, months = CONTRACT_MONTHS): number {
  return Math.floor((price / months) * 100 + 0.5) / 100;
}

interface Account {
  plan_id: string;
  contract_start: Date;
  device_id: string;
  recent_usage: Record<string, unknown>;
}

export class MockTelecom implements DemoStorefront {
  readonly storeName: string;
  readonly products: Map<string, ProductDetails>;
  readonly variants: Map<string, ProductDetails>;
  private readonly users: Map<string, UserPreferences>;
  private readonly orders: OwnedOrder[];
  private readonly policies: Policy[];
  private readonly carts = new SessionCarts();
  private readonly accounts: Map<string, Account | null>;

  constructor(dataDir: string = DATA_DIR) {
    const catalog = loadCatalog(dataDir);
    this.products = catalog.listings;
    this.variants = catalog.variants;
    this.storeName = String(catalog.raw.store_name ?? 'the store');
    this.users = loadUsers(dataDir);
    this.orders = loadOrders(dataDir);
    this.policies = loadPolicies(dataDir);
    // Seeded billing state. The contract start is anchored to boot so the account is always in
    // month 23 of 24; everything else is derived from it in getAccountContext.
    this.accounts = new Map([
      [
        'demo-user',
        {
          plan_id: 'AM-PLAN-101',
          contract_start: addMonths(today(), -(CONTRACT_MONTHS - 1)),
          device_id: 'AM-DEV-201',
          recent_usage: {
            avg_gb_per_month_last_3: 14.2,
            cycles_gb_last_3: [13.4, 14.9, 14.3],
            top_ups_last_3_months: 4,
            note: 'hit the 5GB allowance in each of the last 3 cycles',
          },
        },
      ],
      ['demo-user-2', null],
    ]);
  }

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

  private score(product: ProductDetails, queryTokens: string[]): number {
    return keywordScore(this.searchableText(product), SEARCH_WEIGHTS, queryTokens, SYNONYMS);
  }

  private static hardFilter(product: ProductDetails, filters: SearchFilters): boolean {
    if (!withinPriceAndRating(product, filters)) return false;
    const need = minDataGb(filters);
    return need === null || meetsDataNeed(product, need);
  }

  private static softFilter(product: ProductDetails, filters: SearchFilters): boolean {
    return matchesAttributeFilters(product, filters, new Set([MIN_DATA_GB]));
  }

  async searchProducts(_session: ShoppingSessionContext, query: string, filters: SearchFilters | undefined, limit: number): Promise<Product[]> {
    return rankProducts(this.products.values(), query, filters, limit, {
      score: (p, t) => this.score(p, t),
      hardFilter: MockTelecom.hardFilter,
      softFilter: MockTelecom.softFilter,
    }).map(summaryOf);
  }

  product(productId: string): ProductDetails | null {
    return findProduct(this.products, this.variants, productId);
  }

  async getProductDetails(_session: ShoppingSessionContext, productId: string): Promise<ProductDetails | null> {
    return this.product(productId);
  }

  async getCart(session: ShoppingSessionContext): Promise<Cart> {
    return this.carts.cart(session.sessionId);
  }

  private categoryOf(productId: string): string {
    return this.product(productId)?.category ?? '';
  }

  async addToCart(session: ShoppingSessionContext, productId: string, quantity: number): Promise<Cart> {
    const product = this.product(productId);
    if (!product || hasOptions(product)) throw new Error(`unknown or family product ${productId}`);
    if (!product.in_stock) {
      const family = product.variant_of ? this.product(product.variant_of) : null;
      throw new Unavailable(unavailableDetail(product, family));
    }
    const lines = this.carts.linesOf(session.sessionId);
    if (SINGLE_LINE_CATEGORIES.has(product.category ?? '')) {
      // A second plan or internet service is a change of service, not a second line.
      for (const other of [...lines.keys()]) if (this.categoryOf(other) === product.category) lines.delete(other);
      quantity = 1;
    } else {
      quantity += lines.get(productId)?.quantity ?? 0;
    }
    return this.carts.put(session.sessionId, product, quantity);
  }

  async updateCartItem(session: ShoppingSessionContext, productId: string, quantity: number): Promise<Cart> {
    if (SINGLE_LINE_CATEGORIES.has(this.categoryOf(productId))) quantity = Math.min(quantity, 1);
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

  /** The subscriber's account as of `on` (today unless a test says otherwise): eligibility,
   *  trade-in, and the bill are computed from the contract clock and the catalog. */
  async getAccountContext(session: ShoppingSessionContext, on?: Date): Promise<Record<string, unknown> | null> {
    const account = this.accounts.get(session.userId);
    if (!account) return null;
    const asOf = on ?? today();
    const plan = this.products.get(account.plan_id);
    const device = this.products.get(account.device_id);
    const start = account.contract_start;
    const month = monthsBetween(start, asOf);
    const earlyDate = addMonths(start, EARLY_UPGRADE_MONTH);
    const outrightDate = addMonths(start, CONTRACT_MONTHS);

    let eligibility: Record<string, unknown>;
    if (month >= CONTRACT_MONTHS) {
      eligibility = { eligible: true, kind: 'outright', reason: `device agreement completed (month ${month} of ${CONTRACT_MONTHS})` };
    } else if (month >= EARLY_UPGRADE_MONTH) {
      eligibility = {
        eligible: true,
        kind: 'early-with-trade-in',
        reason: `month ${month} of ${CONTRACT_MONTHS}; early upgrade available with a qualifying trade-in; outright upgrade on ${isoDate(outrightDate)}`,
      };
    } else {
      eligibility = { eligible: false, kind: 'not-yet', reason: `month ${month} of ${CONTRACT_MONTHS}; early upgrade with trade-in opens on ${isoDate(earlyDate)}` };
    }

    let tradeIn: Record<string, unknown> | null = null;
    if (device) {
      const tier = device.attributes.trade_in_tier ?? 'C';
      tradeIn = {
        device: device.title,
        tier,
        estimated_credit_usd: TRADE_IN_CREDITS[tier] ?? 0,
        condition_assumption: 'assumes qualifying condition: powers on, screen intact, activation lock removed',
        quote_valid_through: isoDate(addDays(asOf, TRADE_IN_QUOTE_DAYS)),
        note: 'applied as 24 monthly bill credits; estimate re-runs on arrival if the device condition differs',
      };
    }

    const installmentsRemaining = Math.max(CONTRACT_MONTHS - month, 0);
    const installment = device && installmentsRemaining > 0 ? installmentOf(device.price) : 0;
    const monthlyBill = Math.round(((plan?.price ?? 0) + installment) * 100) / 100;

    const usage: Record<string, unknown> = { ...account.recent_usage };
    const topUp = this.products.get(TOP_UP_PRODUCT_ID);
    if (topUp) usage.top_up_spend_usd_last_3_months = Math.round(Number(usage.top_ups_last_3_months ?? 0) * topUp.price * 100) / 100;

    return {
      current_plan: {
        product_id: plan?.product_id ?? account.plan_id,
        name: plan?.title ?? account.plan_id,
        price_per_month: plan?.price ?? null,
        data_allowance_gb: plan?.attributes.data_allowance_gb ?? null,
      },
      contract: { started: isoDate(start), month, of_months: CONTRACT_MONTHS, ends: isoDate(outrightDate), early_upgrade_on: isoDate(earlyDate) },
      device: {
        product_id: device?.product_id ?? account.device_id,
        name: device?.title ?? account.device_id,
        installments_remaining: installmentsRemaining,
        installment_usd: installment,
      },
      upgrade_eligibility: eligibility,
      trade_in_estimate: tradeIn,
      monthly_bill_usd: monthlyBill,
      recent_usage: usage,
    };
  }

  /** The service-facts box for a plan or home-internet tier; devices and add-ons have none. */
  async getDisclosure(_session: ShoppingSessionContext, productId: string): Promise<Disclosure | null> {
    const product = this.products.get(productId);
    if (!product || (product.category !== 'plans' && product.category !== 'home-internet')) return null;
    const attrs = product.attributes;
    const money = (v: number) => `$${Number.isInteger(v) ? v : String(v)}`;
    const rows: DisclosureRow[] = [
      { label: 'Monthly price', value: money(product.price), note: 'includes the $5/mo AutoPay & paperless discount' },
      { label: 'Additional monthly fees', value: `${money(NETWORK_SURCHARGE_USD)}/line Network Compliance Surcharge`, note: 'an ACME Mobile charge, not a government tax; taxes vary by location' },
      { label: 'One-time fees', value: '$35 activation, waived online' },
      { label: 'Early termination fee', value: (attrs.contract_term ?? 'none') === 'none' ? '$0' : '$175, reduced $10 per completed month' },
    ];
    if (product.category === 'home-internet') {
      rows.push(
        { label: 'Typical download speed', value: `${attrs.typical_download_mbps ?? '—'} Mbps` },
        { label: 'Typical upload speed', value: `${attrs.typical_upload_mbps ?? '—'} Mbps` },
        { label: 'Typical latency', value: `${attrs.typical_latency_ms ?? '—'} ms` },
        { label: 'Data included', value: attrs.data_cap === 'none' ? 'Unlimited' : (attrs.data_cap ?? '—'), note: 'no overage charges' },
        { label: 'Equipment fee', value: (attrs.equipment_fee ?? '0') === '0' ? '$0, gateway included' : `$${attrs.equipment_fee}/mo` },
      );
    } else {
      const allowance = attrs.data_allowance_gb ?? '—';
      rows.push(
        {
          label: 'High-speed data',
          value: allowance === 'unlimited' ? 'Unlimited' : `${allowance} GB`,
          note: allowance === 'unlimited' ? undefined : 'then 512 Kbps, no overage charges',
        },
        { label: 'Network management', value: `may be deprioritized past ${attrs.deprioritization_threshold_gb ?? '—'} GB during congestion` },
        { label: 'Video resolution', value: attrs.video_quality ?? '—' },
      );
    }
    if ((attrs.price_guarantee ?? 'none') !== 'none') {
      rows.push({ label: 'Price guarantee', value: attrs.price_guarantee!, note: 'covers the plan price; taxes, fees, and add-ons excluded' });
    }
    rows.push({ label: 'Estimated all-in', value: `$${(product.price + NETWORK_SURCHARGE_USD).toFixed(2)}/mo`, note: 'plan + ACME surcharge, before location taxes' });
    return {
      title: `${product.title}: service facts`,
      product_id: product.product_id,
      rows,
      sources: ['plan-pricing-disclosures', 'network-management-disclosure', 'data-top-ups-and-overage', 'early-termination'],
      footnotes: ['Prices shown include the AutoPay and paperless billing discount.', 'Typical speeds are medians measured across the network in the last quarter.'],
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

  /** Activation, shipping or pickup, and installation, by what is in the order. */
  async getFulfillmentOptions(_session: ShoppingSessionContext, productIds: string[]): Promise<FulfillmentOption[]> {
    const categories = new Set(productIds.map((id) => this.product(id)?.category).filter(Boolean));
    const options: FulfillmentOption[] = [];
    if (categories.has('plans') || categories.has('add-ons') || categories.size === 0) {
      options.push(
        { method: 'delivery', eta: 'eSIM; activates in minutes after checkout, QR code arrives by email', fee: 0 },
        { method: 'shipping', eta: 'physical SIM kit, free 2-day shipping', fee: 0 },
      );
    }
    if (categories.has('devices')) {
      options.push(
        { method: 'shipping', eta: 'free 2-day shipping, signature on delivery', fee: 0 },
        { method: 'pickup', eta: 'ready today', fee: 0, location: 'ACME Mobile store' },
      );
    }
    if (categories.has('home-internet')) {
      options.push(
        { method: 'shipping', eta: 'self-install kit, 3-5 business days; setup takes about 15 minutes', fee: 0 },
        { method: 'delivery', eta: 'technician installation; next available window within 7 days', fee: 0 },
      );
    }
    return options;
  }
}
