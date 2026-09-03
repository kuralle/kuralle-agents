// The built-in shopping components: payload schemas (what the model may send) and the joins
// that turn a payload into what the host renders. Ids without session provenance are dropped
// and reported; a component left with nothing canonical to show is refused.

import { z } from 'zod';
import {
  CHIPS_COMPONENT,
  CHIPS_TOOL,
  PresentationRefused,
  presentSuggestionsPayload,
  type EnrichmentContext,
  type PresentationComponent,
} from '../common/presentation.js';
import type { StorefrontBackend } from './backend.js';
import type { ShoppingAgentConfig } from './config.js';
import { PROVENANCE_GATE } from './gates.js';
import { cartPayload } from './serialization.js';
import { compact, type Product, type ShoppingSessionContext, type ShoppingSessionState } from './types.js';

export type ShoppingEnrichment = EnrichmentContext<
  StorefrontBackend,
  ShoppingAgentConfig,
  ShoppingSessionContext,
  ShoppingSessionState
>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- payload types differ per component
export type ShoppingComponent<P = any> = PresentationComponent<
  P,
  StorefrontBackend,
  ShoppingAgentConfig,
  ShoppingSessionContext,
  ShoppingSessionState
>;

const sessionProductId = (role = 'product_id returned by a tool this session.') => z.string().describe(role);
const title = (what: string) => z.string().max(80).describe(`Short heading for the ${what}.`).optional();

export const presentProductsPayload = z.object({
  title: title('set of cards'),
  layout: z.enum(['carousel', 'grid', 'list']).describe('Card layout; carousel when omitted.').optional(),
  picks: z
    .array(
      z.object({
        product_id: sessionProductId(),
        reason: z.string().max(140).describe('One clause tying the pick to a stated need.').optional(),
      }),
    )
    .min(1)
    .max(12)
    .describe('Products to show, recommended pick first.'),
});

export const presentComparisonPayload = z.object({
  title: title('comparison'),
  entries: z
    .array(
      z.object({
        product_id: sessionProductId(),
        pros: z.array(z.string()).max(4).describe('Short advantages, from tool results.').optional(),
        cons: z.array(z.string()).max(3).describe('Short drawbacks, from tool results.').optional(),
        best_for: z.string().max(80).describe('Who or what this option suits best.').optional(),
      }),
    )
    .min(2)
    .max(4)
    .describe('The finalists being compared.'),
  dimensions: z.array(z.string()).max(6).describe('The dimensions the customer is weighing.').optional(),
  recommended_product_id: sessionProductId('The entry you recommend.').optional(),
});

export const presentPlanPayload = z.object({
  title: z.string().max(80).describe('Short heading for the plan.'),
  intro: z.string().max(240).describe('One or two lines of framing, assumptions included.').optional(),
  steps: z
    .array(
      z.object({
        label: z.string().max(120).describe("Step name in the customer's words."),
        detail: z.string().max(240).describe('One line on what the step covers.').optional(),
        product_ids: z.array(z.string()).max(8).describe('Items for this step, your pick first.').optional(),
      }),
    )
    .min(1)
    .max(12)
    .describe("The plan's steps, in working order."),
});

export const presentGuidePayload = z.object({
  title: z.string().max(80).describe('Short heading for the guide.'),
  sections: z
    .array(
      z.object({
        heading: z.string().max(80).describe('Section heading.'),
        body: z.string().max(600).describe('Section text.'),
      }),
    )
    .min(1)
    .max(8)
    .describe('Sections of one to three sentences each.'),
  related_product_ids: z.array(z.string()).max(8).describe('Products from this session the guide relates to.').optional(),
  sources: z.array(z.string()).max(5).describe('Guides or pages the sections were drawn from.').optional(),
});

export const presentOrderStatusPayload = z.object({
  order_id: z.string().describe('Order id from get_orders or get_order_status.'),
  summary: z.string().max(300).describe('Current state and expected date, in a sentence.'),
  next_step: z.string().max(200).describe('The one concrete thing the customer can do next.').optional(),
});

export const checkoutPayload = z.object({
  note: z.string().max(300).describe('Anything the customer should check before confirming.').optional(),
  fulfillment_method: z.enum(['delivery', 'pickup', 'shipping']).describe('Method the customer chose, when they chose one.').optional(),
});

export const presentDisclosurePayload = z.object({
  product_id: sessionProductId('The product the terms attach to.'),
  title: title('disclosure box'),
});

function record(product: Product): Record<string, unknown> {
  return compact({ ...product });
}

function resolve(state: ShoppingSessionState, productIds: readonly string[], dropped: string[]): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [];
  for (const id of productIds) {
    const product = state.seen_products[id];
    if (product) records.push(record(product));
    else dropped.push(id);
  }
  return records;
}

function noteDropped(context: ShoppingEnrichment, dropped: string[]): void {
  if (dropped.length) context.notes.push(`Skipped unknown product_ids not seen in this session: ${dropped.join(', ')}.`);
}

export function comparisonPriceDelta(entries: Array<{ product_id: string; product: Record<string, unknown> }>): Record<string, unknown> | null {
  const currencies = new Set(entries.map((e) => (e.product.currency as string | undefined) ?? 'USD'));
  if (currencies.size > 1) return null;
  const priced = entries
    .filter((e) => typeof e.product.price === 'number')
    .map((e) => [e.product.price as number, e.product_id] as const)
    .sort((a, b) => a[0] - b[0]);
  if (priced.length < 2) return null;
  const [lowPrice, lowId] = priced[0]!;
  const [highPrice, highId] = priced[priced.length - 1]!;
  const amount = Math.round((highPrice - lowPrice) * 100) / 100;
  if (amount <= 0) return null;
  return { amount, low_product_id: lowId, low_price: lowPrice, high_product_id: highId, high_price: highPrice };
}

const presentProducts: ShoppingComponent<z.infer<typeof presentProductsPayload>> = {
  name: 'present_products',
  component: 'products',
  description:
    "Show products from this session's results as cards; the UI fills in title, price, and image. Layout: carousel by default, grid to scan many options, list when order matters. Each pick's reason is the one judgment of yours on the card.",
  payload: presentProductsPayload,
  enrich: async (payload, context) => {
    const dropped: string[] = [];
    const items: Record<string, unknown>[] = [];
    for (const pick of payload.picks) {
      const product = context.state.seen_products[pick.product_id];
      if (!product) {
        dropped.push(pick.product_id);
        continue;
      }
      items.push(compact({ product: record(product), reason: pick.reason }));
    }
    if (!items.length) {
      throw new PresentationRefused(
        "None of those product_ids came from this session's catalog results. Search first and pick from the results.",
        PROVENANCE_GATE,
      );
    }
    noteDropped(context, dropped);
    return compact({ title: payload.title, layout: payload.layout ?? 'carousel', items });
  },
};

const presentComparison: ShoppingComponent<z.infer<typeof presentComparisonPayload>> = {
  name: 'present_comparison',
  component: 'comparison',
  description:
    'Compare 2-4 finalists side by side, with pros, cons, and what each is best for. Use it once the customer has narrowed to them or asks how they differ; a fresh shortlist goes through present_products. The UI adds the price delta; your text says what the extra money buys.',
  payload: presentComparisonPayload,
  enrich: async (payload, context) => {
    const dropped: string[] = [];
    const entries: Array<Record<string, unknown> & { product_id: string; product: Record<string, unknown> }> = [];
    for (const entry of payload.entries) {
      const product = context.state.seen_products[entry.product_id];
      if (!product) {
        dropped.push(entry.product_id);
        continue;
      }
      entries.push({
        product_id: entry.product_id,
        pros: entry.pros ?? [],
        cons: entry.cons ?? [],
        ...(entry.best_for ? { best_for: entry.best_for } : {}),
        product: record(product),
      });
    }
    if (entries.length < 2) {
      throw new PresentationRefused(
        "A comparison needs at least 2 products whose product_ids came from this session's catalog results.",
        PROVENANCE_GATE,
      );
    }
    noteDropped(context, dropped);
    const enriched: Record<string, unknown> = compact({
      title: payload.title,
      entries,
      dimensions: payload.dimensions ?? [],
      recommended_product_id: payload.recommended_product_id,
    });
    const delta = comparisonPriceDelta(entries);
    if (delta) enriched.price_delta = delta;
    return enriched;
  },
};

const presentPlan: ShoppingComponent<z.infer<typeof presentPlanPayload>> = {
  name: 'present_plan',
  component: 'plan',
  description:
    "Show a plan toward the customer's goal as steps with products attached. When no step will ever carry a product, the answer is know-how; use present_guide.",
  payload: presentPlanPayload,
  enrich: async (payload, context) => {
    const dropped: string[] = [];
    const steps = payload.steps.map((step) =>
      compact({ label: step.label, detail: step.detail, products: resolve(context.state, step.product_ids ?? [], dropped) }),
    );
    noteDropped(context, dropped);
    return compact({ title: payload.title, intro: payload.intro, steps });
  },
};

const presentGuide: ShoppingComponent<z.infer<typeof presentGuidePayload>> = {
  name: 'present_guide',
  component: 'guide',
  description:
    'Show a how-to, an idea, or an itinerary as a card of short sections. Use for guidance that is not a product plan; list sources when web content informed it.',
  payload: presentGuidePayload,
  enrich: async (payload, context) => {
    const dropped: string[] = [];
    const enriched = compact({
      title: payload.title,
      sections: payload.sections,
      sources: payload.sources ?? [],
      related_products: resolve(context.state, payload.related_product_ids ?? [], dropped),
    });
    noteDropped(context, dropped);
    return enriched;
  },
};

const presentOrderStatus: ShoppingComponent<z.infer<typeof presentOrderStatusPayload>> = {
  name: 'present_order_status',
  component: 'order_status',
  description:
    'Show the status card for one order; the UI fills in the order data. Every answer about where an order stands goes through it. When several orders are in flight, send one card per order in the same round.',
  payload: presentOrderStatusPayload,
  enrich: async (payload, context) => {
    const order = await context.backend.getOrder(context.session, payload.order_id);
    if (!order) throw new PresentationRefused(`No order with id ${payload.order_id} — look it up first.`);
    return compact({ ...payload, order: compact({ ...order }) });
  },
};

const checkout: ShoppingComponent<z.infer<typeof checkoutPayload>> = {
  name: 'checkout',
  component: 'checkout',
  description:
    'Stage the current cart as an order summary the customer confirms in the app; it places no order and charges nothing. Use only when the customer asks to check out.',
  payload: checkoutPayload,
  enrich: async (payload, context) => {
    const cart = await context.backend.getCart(context.session);
    if (!cart.items.length) throw new PresentationRefused('The cart is empty — nothing to check out.');
    const enriched: Record<string, unknown> = compact({ ...payload, cart: cartPayload(cart) });
    const handoffs = (await context.backend.checkoutHandoff?.(context.session, cart)) ?? [];
    if (handoffs.length) enriched.handoffs = handoffs.map((h) => compact({ ...h }));
    return enriched;
  },
};

const presentSuggestions: ShoppingComponent<z.infer<typeof presentSuggestionsPayload>> = {
  name: CHIPS_TOOL,
  component: CHIPS_COMPONENT,
  description:
    "Give the turn its 1-4 chips; it ends the reply. Call it in the same round as the turn's last component, without waiting for that component's result. Alone, after the text, only on a turn with no component (a terms answer, a clarifying question, a confirmed add or save).",
  payload: presentSuggestionsPayload,
};

const presentDisclosure: ShoppingComponent<z.infer<typeof presentDisclosurePayload>> = {
  name: 'present_disclosure',
  component: 'disclosure',
  description:
    "Show the standardized disclosure box for one product: its terms, fees, and typical performance as the store's systems state them. Use when an answer states fees or regulated terms for a product, the customer's current plan included.",
  payload: presentDisclosurePayload,
  enrich: async (payload, context) => {
    if (!(payload.product_id in context.state.seen_products)) {
      throw new PresentationRefused(
        "That product_id didn't come from this session's catalog results. Search or look it up first, then disclose it.",
        PROVENANCE_GATE,
      );
    }
    const disclosure = await context.backend.getDisclosure?.(context.session, payload.product_id);
    if (!disclosure) throw new PresentationRefused('No disclosure exists for that product — answer from search_policies content instead.');
    return compact({ ...disclosure });
  },
};

/** The built-ins in the tool list's order. `present_disclosure` is registered only under
 *  `enableDisclosures`; the caller filters. */
export const SHOPPING_PRESENTATION_COMPONENTS: readonly ShoppingComponent[] = [
  presentProducts,
  presentComparison,
  presentPlan,
  presentGuide,
  presentOrderStatus,
  checkout,
  presentSuggestions,
  presentDisclosure,
];
