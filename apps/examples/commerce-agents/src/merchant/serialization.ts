// The merchant read payloads, built once so every path returns the same bytes.

import { MAX_FENCED_CHARS } from '../common/fencing.js';
import { compact } from '../shopping/types.js';
import { MERCHANT_FENCE } from './fencing.js';
import type { InventoryAlert, Listing, ListingDetails, PricingContext } from './types.js';

const VARIANT_ALWAYS = new Set(['listing_id', 'option_values', 'price', 'stock', 'status']);
const PRICING_ALWAYS = new Set(['listing_id', 'option_values', 'current_price', 'unit_cost', 'margin_pct']);

/** A listing as the model reads it; a plain listing carries no option keys. */
export function listingRecord(listing: Listing | ListingDetails): Record<string, unknown> {
  const row = compact({ ...listing });
  for (const key of ['options', 'option_values', 'variants'] as const) {
    const value = row[key];
    if (!value || (Array.isArray(value) ? value.length === 0 : Object.keys(value as object).length === 0)) delete row[key];
  }
  if (Array.isArray(row.review_snippets) && row.review_snippets.length === 0) delete row.review_snippets;
  if (Array.isArray(row.missing_attributes) && row.missing_attributes.length === 0) delete row.missing_attributes;
  return row;
}

export function variantRow(variant: Listing, family: Record<string, unknown>): Record<string, unknown> {
  const row = listingRecord(variant);
  for (const key of ['variant_of', 'options', 'variants']) delete row[key];
  const familyAttributes = (family.attributes as Record<string, string> | undefined) ?? {};
  const attributes: Record<string, string> = {};
  for (const [k, v] of Object.entries(variant.attributes)) if (familyAttributes[k] !== v) attributes[k] = v;
  const kept: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (VARIANT_ALWAYS.has(k) || (k !== 'attributes' && JSON.stringify(family[k]) !== JSON.stringify(v))) kept[k] = v;
  }
  const lead = { listing_id: kept.listing_id, option_values: kept.option_values ?? {} };
  delete kept.listing_id;
  delete kept.option_values;
  return { ...lead, ...kept, ...(Object.keys(attributes).length ? { attributes } : {}) };
}

export function listingDetailsPayload(details: ListingDetails): Record<string, unknown> {
  const family = listingRecord(details);
  delete family.variants;
  const rows = details.variants.map((v) => variantRow(v, family));
  return rows.length ? { ...family, variants: rows } : family;
}

export const SEARCH_EMPTY_HEADER =
  'Search returned 0 results: no listing in this store matched the query. Report that plainly — do not describe a listing that was not returned. Note: search matches listing text, not ids; resolve a listing id with get_listing.';

export function searchResultHeader(count: number): string {
  if (count === 0) return SEARCH_EMPTY_HEADER;
  return `Search returned ${count} result(s): closest text matches — confirm a listing is the one intended before reporting on or staging against it.`;
}

export function searchResultText(query: string, listings: readonly Listing[], maxChars = MAX_FENCED_CHARS): string {
  const payload = { query, result_count: listings.length, results: listings.map(listingRecord) };
  return `${searchResultHeader(listings.length)}\n${MERCHANT_FENCE.fencePayload(payload, maxChars)}`;
}

/** A family's per-variant contexts drop the caps and currency they share with the family row. */
export function pricingContextPayload(context: PricingContext): Record<string, unknown> {
  const { variants, ...rest } = context;
  const payload = compact(rest);
  if (!payload.option_values || Object.keys(payload.option_values as object).length === 0) delete payload.option_values;
  const rows = (variants ?? []).map((variant) => {
    const { variants: _nested, ...variantRest } = variant;
    const row = compact(variantRest);
    const kept: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row)) {
      if (PRICING_ALWAYS.has(k) || JSON.stringify(payload[k]) !== JSON.stringify(v)) kept[k] = v;
    }
    return kept;
  });
  return rows.length ? { ...payload, variants: rows } : payload;
}

export function alertRecord(alert: InventoryAlert): Record<string, unknown> {
  const row = compact({ ...alert });
  if (!row.option_values || Object.keys(row.option_values as object).length === 0) delete row.option_values;
  return row;
}
