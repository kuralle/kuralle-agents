// The cart gates. A cart write accepts only product ids that catalog or order tools returned
// this session (or lines already in the cart), holds an add of a product that still has
// options to choose and points at its variants, caps the resulting line quantity at the
// config's limit, and reports any cap it applied; writes for one session are serialized.

import { cartUpdateEvent, outcomeError, outcomeHeld, outcomeOk, type ToolOutcome } from '../common/outcome.js';
import type { StorefrontBackend } from './backend.js';
import type { ShoppingAgentConfig } from './config.js';
import { STOREFRONT_FENCE } from './fencing.js';
import { cartPayload, cartSummary } from './serialization.js';
import {
  hasOptions,
  rememberProducts,
  type Cart,
  type Order,
  type Product,
  type ShoppingSessionContext,
  type ShoppingSessionState,
} from './types.js';

export const PROVENANCE_GATE = 'provenance';
export const OPTIONS_GATE = 'options';

export function provenanceError(productId: string): string {
  return (
    `product_id ${productId} was not returned by catalog or order tools in this session. ` +
    'Resolve it first: call get_product_details with this exact id (text search does not match product ids), ' +
    'or find it via search or order history, then add it using a product_id from those results.'
  );
}

export function checkProvenance(state: ShoppingSessionState, productId: string): ToolOutcome | null {
  if (productId in state.seen_products) return null;
  return outcomeHeld(PROVENANCE_GATE, provenanceError(productId));
}

export function optionsError(product: Product): string {
  const names = STOREFRONT_FENCE.sanitizeText(Object.keys(product.options).join(', '), 60);
  return (
    `product_id ${product.product_id} has options still to choose (${names}), so the cart takes one of its variants. ` +
    "Settle each option from what the customer said or the customer's profile, ask once with the values as chips when one is still open, " +
    "then add the matching variant's product_id from the variants get_product_details returns for this id."
  );
}

export function checkOptions(state: ShoppingSessionState, productId: string): ToolOutcome | null {
  const product = state.seen_products[productId];
  if (!product || !hasOptions(product)) return null;
  return outcomeHeld(OPTIONS_GATE, optionsError(product));
}

/** Items on the customer's own orders count as provenance, so a reorder needs no search. */
export function rememberOrderItems(state: ShoppingSessionState, orders: readonly Order[]): void {
  rememberProducts(
    state,
    orders.flatMap((order) =>
      order.items.map((item) => ({
        product_id: item.product_id,
        title: item.title,
        price: item.price,
        currency: order.currency,
        labels: [],
        attributes: {},
        in_stock: true,
        options: {},
        option_values: item.option_values,
        variant_of: item.variant_of,
      })),
    ),
  );
}

// ponytail: one chain per session id, never pruned; a long-lived process with many sessions
// should evict entries when their session is deleted.
const cartLocks = new Map<string, Promise<void>>();

async function withCartLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  const previous = cartLocks.get(sessionId) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  cartLocks.set(
    sessionId,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}

function written(text: string, cart: Cart): ToolOutcome {
  return outcomeOk(text, [cartUpdateEvent(cartPayload(cart))]);
}

export interface CartGateDeps {
  backend: StorefrontBackend;
  config: ShoppingAgentConfig;
  session: ShoppingSessionContext;
  state: ShoppingSessionState;
}

export async function gatedAddToCart(deps: CartGateDeps, productId: string, quantity: number): Promise<ToolOutcome> {
  const held = checkProvenance(deps.state, productId) ?? checkOptions(deps.state, productId);
  if (held) return held;
  const requested = Math.max(1, quantity);
  const maxQuantity = deps.config.maxQuantityPerItem;
  return withCartLock(deps.session.sessionId, async () => {
    const current = await deps.backend.getCart(deps.session);
    const existing = current.items.find((i) => i.product_id === productId);
    if (!existing && current.items.length >= deps.config.maxCartLines) return outcomeError('The cart is full.');
    const allowed = Math.min(requested, Math.max(0, maxQuantity - (existing?.quantity ?? 0)));
    if (allowed <= 0) return outcomeError(`This item is already at the per-item limit of ${maxQuantity}.`);
    const cart = await deps.backend.addToCart(deps.session, productId, allowed);
    const capped = allowed < requested ? ` (capped at the per-item limit of ${maxQuantity})` : '';
    return written(`Added ${productId} x${allowed}${capped}. Cart now has ${cartSummary(cart)}.`, cart);
  });
}

export async function gatedUpdateCartItem(deps: CartGateDeps, productId: string, quantity: number): Promise<ToolOutcome> {
  const requested = Math.max(1, quantity);
  const applied = Math.min(requested, deps.config.maxQuantityPerItem);
  return withCartLock(deps.session.sessionId, async () => {
    const held = await checkProvenanceOrCart(deps, productId);
    if (held) return held;
    const cart = await deps.backend.updateCartItem(deps.session, productId, applied);
    const capped = applied < requested ? ` (capped at the per-item limit of ${deps.config.maxQuantityPerItem})` : '';
    return written(`Updated quantity${capped}. Cart now has ${cartSummary(cart)}.`, cart);
  });
}

export async function gatedRemoveFromCart(deps: CartGateDeps, productId: string): Promise<ToolOutcome> {
  return withCartLock(deps.session.sessionId, async () => {
    const held = await checkProvenanceOrCart(deps, productId);
    if (held) return held;
    const cart = await deps.backend.removeFromCart(deps.session, productId);
    return written(`Removed. Cart now has ${cartSummary(cart)}.`, cart);
  });
}

/** Update and remove also accept a line already in the cart, which may predate the session. */
async function checkProvenanceOrCart(deps: CartGateDeps, productId: string): Promise<ToolOutcome | null> {
  if (checkProvenance(deps.state, productId) === null) return null;
  const current = await deps.backend.getCart(deps.session);
  if (current.items.some((item) => item.product_id === productId)) return null;
  return outcomeHeld(PROVENANCE_GATE, provenanceError(productId));
}
