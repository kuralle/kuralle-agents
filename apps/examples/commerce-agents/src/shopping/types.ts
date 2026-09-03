// The shopping agent's domain models: what a storefront backend returns and the session
// records the gates and enrichment read. Record fields keep the reference's snake_case wire
// shape so the reference web apps' `lib/types.ts` still describe them.

import { z } from 'zod';
import { remember, round2, type ClockContext } from '../common/types.js';

export interface Product {
  product_id: string;
  title: string;
  brand?: string;
  price: number;
  currency: string;
  rating?: number;
  review_count?: number;
  image_url?: string;
  category?: string;
  labels: string[];
  attributes: Record<string, string>;
  in_stock: boolean;
  short_description?: string;
  /** A family: each option with its values in display order. Search returns it and the cart refuses it. */
  options: Record<string, string[]>;
  /** A variant: one value per option. */
  option_values: Record<string, string>;
  variant_of?: string;
}

export interface ProductDetails extends Product {
  long_description?: string;
  specs: Record<string, string>;
  review_highlights: string[];
  variants: ProductDetails[];
}

export function hasOptions(product: Product): boolean {
  return Object.keys(product.options).length > 0;
}

export const searchFiltersSchema = z
  .object({
    category: z.string().describe('Catalog category name.').optional(),
    min_price: z.number().describe('Lowest acceptable price.').optional(),
    max_price: z.number().describe('Price ceiling the customer stated.').optional(),
    min_rating: z.number().describe('Lowest acceptable average rating.').optional(),
    attributes: z
      .record(z.string(), z.string())
      .describe('Attribute or option filters as key/value pairs, e.g. {"material": "wool"}.')
      .optional(),
    sort: z
      .enum(['relevance', 'price_asc', 'price_desc', 'rating'])
      .describe('Result order; relevance unless the customer asked otherwise.')
      .optional(),
  })
  .describe('Constraints the customer stated; leave guesses in the query.');

export interface SearchFilters {
  category?: string;
  min_price?: number;
  max_price?: number;
  min_rating?: number;
  attributes: Record<string, string>;
  sort: 'relevance' | 'price_asc' | 'price_desc' | 'rating';
}

export function normalizeFilters(raw: z.infer<typeof searchFiltersSchema> | undefined): SearchFilters | undefined {
  if (!raw) return undefined;
  return { ...raw, attributes: raw.attributes ?? {}, sort: raw.sort ?? 'relevance' };
}

export interface CartItem {
  product_id: string;
  title: string;
  price: number;
  quantity: number;
  image_url?: string;
  option_values: Record<string, string>;
  variant_of?: string;
}

export function lineTotal(item: CartItem): number {
  return round2(item.price * item.quantity);
}

export interface CheckoutHandoff {
  url: string;
  label?: string;
  seller?: string;
}

export interface Cart {
  items: CartItem[];
  currency: string;
}

export function cartItemCount(cart: Cart): number {
  return cart.items.reduce((sum, item) => sum + item.quantity, 0);
}

export function cartSubtotal(cart: Cart): number {
  return round2(cart.items.reduce((sum, item) => sum + lineTotal(item), 0));
}

export interface UserPreferences {
  user_id: string;
  display_name?: string;
  loyalty_tier?: string;
  default_location?: string;
  preferences: Record<string, string>;
}

export type OrderStatus =
  | 'processing'
  | 'shipped'
  | 'out_for_delivery'
  | 'delivered'
  | 'delayed'
  | 'cancelled'
  | 'return_initiated'
  | 'refunded';

export interface OrderItem {
  product_id: string;
  title: string;
  quantity: number;
  price: number;
  option_values: Record<string, string>;
  variant_of?: string;
}

export interface Order {
  order_id: string;
  status: OrderStatus;
  /** ISO timestamp. */
  placed_at: string;
  items: OrderItem[];
  total: number;
  currency: string;
  estimated_delivery?: string;
  tracking_url?: string;
}

export interface Policy {
  policy_id: string;
  title: string;
  category?: string;
  content: string;
}

export interface DisclosureRow {
  label: string;
  value: string;
  note?: string;
}

/** A facts box the backend authors in full; the model only chooses the product. */
export interface Disclosure {
  title: string;
  product_id: string;
  rows: DisclosureRow[];
  sources: string[];
  footnotes: string[];
}

export interface FulfillmentOption {
  method: 'delivery' | 'pickup' | 'shipping';
  eta: string;
  fee: number;
  location?: string;
}

export const pageContextSchema = z.object({
  page_type: z.enum(['home', 'search', 'product', 'cart', 'orders', 'other']).default('home'),
  product_id: z.string().optional(),
  query: z.string().optional(),
  extra: z.record(z.string(), z.unknown()).default({}),
});

export type PageContext = z.infer<typeof pageContextSchema>;

export interface ShoppingSessionContext extends ClockContext {
  sessionId: string;
  userId: string;
  page?: PageContext;
}

/** Held on the Kuralle session for its lifetime. `seen_products` is the provenance record:
 *  cart writes accept only ids in it, and presentation payloads are enriched from it. */
export interface ShoppingSessionState {
  seen_products: Record<string, Product>;
}

export function emptyShoppingState(): ShoppingSessionState {
  return { seen_products: {} };
}

export function rememberProducts(state: ShoppingSessionState, products: readonly Product[]): void {
  for (const product of products) remember(state.seen_products, product.product_id, summaryOf(product));
}

/** The record shape provenance keeps: a product without its detail-only fields. */
export function summaryOf(product: Product | ProductDetails): Product {
  return {
    product_id: product.product_id,
    title: product.title,
    brand: product.brand,
    price: product.price,
    currency: product.currency,
    rating: product.rating,
    review_count: product.review_count,
    image_url: product.image_url,
    category: product.category,
    labels: [...product.labels],
    attributes: { ...product.attributes },
    in_stock: product.in_stock,
    short_description: product.short_description,
    options: { ...product.options },
    option_values: { ...product.option_values },
    variant_of: product.variant_of,
  };
}

/** Drop undefined values so a record serializes as the reference's `exclude_none` dump. */
export function compact<T extends Record<string, unknown>>(record: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined || value === null) continue;
    out[key] = value;
  }
  return out;
}
