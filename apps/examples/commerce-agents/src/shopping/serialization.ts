// The payloads read tools hand the model, built once so every path returns the same bytes.

import { MAX_FENCED_CHARS } from '../common/fencing.js';
import { STOREFRONT_FENCE } from './fencing.js';
import {
  cartItemCount,
  cartSubtotal,
  compact,
  lineTotal,
  type Cart,
  type CartItem,
  type FulfillmentOption,
  type Order,
  type Policy,
  type Product,
  type ProductDetails,
} from './types.js';

function nonEmpty<T extends Record<string, unknown> | unknown[]>(value: T): T | undefined {
  return (Array.isArray(value) ? value.length : Object.keys(value).length) ? value : undefined;
}

export function compactProduct(product: Product): Record<string, unknown> {
  return compact({
    product_id: product.product_id,
    title: product.title,
    brand: product.brand,
    price: product.price,
    currency: product.currency,
    rating: product.rating,
    review_count: product.review_count,
    in_stock: product.in_stock,
    labels: nonEmpty(product.labels),
    attributes: nonEmpty(product.attributes),
    options: nonEmpty(product.options),
    option_values: nonEmpty(product.option_values),
    variant_of: product.variant_of,
    short_description: product.short_description,
  });
}

const VARIANT_ALWAYS = new Set(['product_id', 'option_values', 'price', 'in_stock']);

/** A variant inside its family's record: its id, option values, price, stock, and only the
 *  fields and attributes where it differs from the family. */
export function variantRow(variant: Product, family: Record<string, unknown>): Record<string, unknown> {
  const row = compactProduct(variant);
  delete row.variant_of;
  const familyAttributes = (family.attributes as Record<string, string> | undefined) ?? {};
  const attributes: Record<string, string> = {};
  for (const [k, v] of Object.entries(variant.attributes)) if (familyAttributes[k] !== v) attributes[k] = v;
  const kept: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (VARIANT_ALWAYS.has(k) || (k !== 'attributes' && JSON.stringify(family[k]) !== JSON.stringify(v))) kept[k] = v;
  }
  const lead = { product_id: kept.product_id, option_values: kept.option_values ?? {} };
  delete kept.product_id;
  delete kept.option_values;
  return { ...lead, ...kept, ...(Object.keys(attributes).length ? { attributes } : {}) };
}

export function productDetailsPayload(details: ProductDetails): Record<string, unknown> {
  const family = compactProduct(details);
  return compact({
    ...family,
    long_description: details.long_description,
    specs: nonEmpty(details.specs),
    review_highlights: nonEmpty(details.review_highlights),
    variants: nonEmpty(details.variants.map((v) => variantRow(v, family))),
  });
}

export const SEARCH_EMPTY_HEADER =
  'Search returned 0 results: nothing in the catalog matched this query. Run the broader retry before telling the customer it is not carried, and do not present a different product as the requested one. Search matches product text, not ids; resolve a product id with get_product_details.';

export function searchResultHeader(count: number): string {
  if (count === 0) return SEARCH_EMPTY_HEADER;
  return (
    `Search returned ${count} result(s): the catalog's closest text matches, which can include related items rather than the exact thing searched for. ` +
    'Treat a result as the requested item only if its title and attributes match; if none do, the item was not found, and anything you offer instead is named as a stand-in.'
  );
}

export function searchResultText(query: string, products: readonly Product[], maxChars = MAX_FENCED_CHARS): string {
  const payload = { query, result_count: products.length, results: products.map(compactProduct) };
  return `${searchResultHeader(products.length)}\n${STOREFRONT_FENCE.fencePayload(payload, maxChars)}`;
}

export function cartSummary(cart: Cart): string {
  return `${cartItemCount(cart)} item(s), subtotal ${cartSubtotal(cart).toFixed(2)} ${cart.currency}`;
}

export function cartLinePayload(item: CartItem): Record<string, unknown> {
  const line: Record<string, unknown> = { ...item, line_total: lineTotal(item) };
  if (!Object.keys(item.option_values).length) delete line.option_values;
  if (!item.variant_of) delete line.variant_of;
  if (item.image_url === undefined) delete line.image_url;
  return line;
}

export function cartPayload(cart: Cart): Record<string, unknown> {
  return {
    items: cart.items.map(cartLinePayload),
    item_count: cartItemCount(cart),
    subtotal: cartSubtotal(cart),
    currency: cart.currency,
  };
}

export function orderPayload(order: Order): Record<string, unknown> {
  return compact({
    ...order,
    items: order.items.map((item) => {
      const payload = compact({ ...item });
      if (!Object.keys(item.option_values).length) delete payload.option_values;
      return payload;
    }),
  });
}

export function ordersPayload(orders: readonly Order[]): unknown {
  return orders.length ? orders.map(orderPayload) : { note: 'No orders found.' };
}

export function policiesPayload(policies: readonly Policy[]): unknown {
  return policies.length ? policies.map((p) => compact({ ...p })) : { note: 'No matching policy content.' };
}

export function fulfillmentPayload(options: readonly FulfillmentOption[]): unknown {
  return options.length ? options.map((o) => compact({ ...o })) : { note: 'No fulfillment options available.' };
}
