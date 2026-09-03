// `present_venue_map`: a schematic of the room (labelled tier blocks in a small viewbox, not
// seat geometry). The model names a ticket of the event and may highlight or recommend tiers;
// every block, price, and count is built here from the venue fixture and live inventory.

import { z } from 'zod';
import { PresentationValueError } from '../../common/presentation.js';
import type { ShoppingComponent } from '../../shopping/presentation.js';
import type { MockTicketing } from './mockTicketing.js';

export const venueMapPayload = z.object({
  product_id: z.string().describe("Any ticket product_id for the event, from this session's search results — the schematic renders that product's whole event."),
  title: z.string().max(80).optional(),
  highlight_product_ids: z.array(z.string()).max(4).describe("Ticket product_ids from this session's results to visually highlight.").optional(),
  recommended_product_id: z.string().optional(),
});

export const presentVenueMap: ShoppingComponent<z.infer<typeof venueMapPayload>> = {
  name: 'present_venue_map',
  component: 'venue_map',
  description:
    "Show a stylized venue schematic for one event: every tier as a labeled, color-codable block with its live all-in price and availability. Use when the user is choosing between tiers or asks where seats are. Pass any ticket product_id for the event from this session's search results; the UI renders that product's whole event and fills in every price and count from the venue's live inventory. You may highlight up to 4 tier product_ids and recommend one.",
  payload: venueMapPayload,
  enrich: async (payload, context) => {
    const backend = context.backend as MockTicketing;
    const seen = context.state.seen_products;
    const sample = backend.products.get(payload.product_id);
    if (!(payload.product_id in seen) || !sample || (sample.category !== 'tickets' && sample.category !== 'resale')) {
      throw new PresentationValueError(
        "That product_id isn't a ticket from this session's catalog results. Search for the event's tickets first, then map the venue using one of those ticket product_ids.",
      );
    }
    const eventId = sample.attributes.event_id ?? '';
    const venue = backend.venues.get(sample.attributes.venue_id ?? '');
    if (!venue) throw new PresentationValueError('No venue schematic exists for that event.');

    const tiersByCode = new Map<string, (typeof sample)>();
    for (const product of backend.products.values()) {
      if (product.attributes.event_id === eventId && product.category === 'tickets') tiersByCode.set(product.attributes.tier_code ?? '', product);
    }
    let highlight = new Set((payload.highlight_product_ids ?? []).filter((pid) => pid in seen && backend.products.has(pid)));
    const recommended =
      payload.recommended_product_id && payload.recommended_product_id in seen && backend.products.has(payload.recommended_product_id)
        ? payload.recommended_product_id
        : null;
    const tierIds = new Set([...tiersByCode.values()].map((p) => p.product_id));
    if (tierIds.size && [...tierIds].every((id) => highlight.has(id))) highlight = new Set(recommended ? [recommended] : []);

    const sections = ((venue.sections as Array<Record<string, unknown>>) ?? []).map((section) => {
      const entry: Record<string, unknown> = {
        section_id: section.section_id,
        label: section.label,
        kind: section.kind,
        x: section.x,
        y: section.y,
        w: section.w,
        h: section.h,
      };
      if ('short_label' in section) entry.short_label = section.short_label;
      const tier = tiersByCode.get(String(section.tier_code ?? ''));
      if (tier) {
        const remaining = backend.engine.remaining(tier.product_id);
        Object.assign(entry, {
          product_id: tier.product_id,
          tier: tier.attributes.tier,
          price_all_in: tier.price,
          currency: tier.currency,
          remaining,
          status: remaining === 0 ? 'sold_out' : 'on_sale',
          highlighted: highlight.has(tier.product_id),
        });
      }
      return entry;
    });

    const enriched: Record<string, unknown> = {
      event: { event_id: eventId, name: sample.attributes.event_name, date: sample.attributes.event_date, time: sample.attributes.event_time },
      venue: { venue_id: venue.venue_id, name: venue.name, city: venue.city, viewbox: venue.viewbox },
      sections,
    };
    if (payload.title) enriched.title = payload.title;
    if (recommended) enriched.recommended_product_id = recommended;
    return enriched;
  },
};
