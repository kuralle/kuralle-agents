// The StorefrontBackend interface: the one integration surface an adopter implements, mapping
// each method onto their catalog, cart, profile, order, and policy services. Everything these
// methods return reaches the model as fenced data.

import type {
  Cart,
  CheckoutHandoff,
  Disclosure,
  FulfillmentOption,
  Order,
  Policy,
  Product,
  ProductDetails,
  SearchFilters,
  ShoppingSessionContext,
  UserPreferences,
} from './types.js';

/** Something this store does not provide for the item or context in hand, as opposed to a
 *  system that is down. The executor tells the model the store does not offer it. */
export class NotOffered extends Error {
  override readonly name = 'NotOffered';
}

/** Raised by `addToCart` for a product or variant that exists but cannot be bought right now.
 *  The message names ids only. */
export class Unavailable extends Error {
  override readonly name = 'Unavailable';
}

/** Every method acts for the customer in `session`, calling that system's own API server-side.
 *  The cart methods are the only writes; each arrives after the provenance gate and quantity
 *  caps and returns the whole cart. No method places an order or moves money. */
export interface StorefrontBackend {
  searchProducts(
    session: ShoppingSessionContext,
    query: string,
    filters: SearchFilters | undefined,
    limit: number,
  ): Promise<Product[]>;
  getProductDetails(session: ShoppingSessionContext, productId: string): Promise<ProductDetails | null>;

  getCart(session: ShoppingSessionContext): Promise<Cart>;
  addToCart(session: ShoppingSessionContext, productId: string, quantity: number): Promise<Cart>;
  updateCartItem(session: ShoppingSessionContext, productId: string, quantity: number): Promise<Cart>;
  removeFromCart(session: ShoppingSessionContext, productId: string): Promise<Cart>;

  getPreferences(session: ShoppingSessionContext): Promise<UserPreferences>;
  /** Where this cart is paid for when that is not a route in the host app. Never reaches the model. */
  checkoutHandoff?(session: ShoppingSessionContext, cart: Cart): Promise<CheckoutHandoff[]>;
  /** Optional account facts for the dynamic context block; sent every request, so keep it small. */
  getAccountContext?(session: ShoppingSessionContext): Promise<Record<string, unknown> | null>;

  getOrders(session: ShoppingSessionContext, limit: number): Promise<Order[]>;
  getOrder(session: ShoppingSessionContext, orderId: string): Promise<Order | null>;
  searchPolicies(session: ShoppingSessionContext, query: string): Promise<Policy[]>;

  /** The facts box `present_disclosure` renders; exists only under `enableDisclosures`. */
  getDisclosure?(session: ShoppingSessionContext, productId: string): Promise<Disclosure | null>;

  getFulfillmentOptions(session: ShoppingSessionContext, productIds: string[]): Promise<FulfillmentOption[]>;
}
