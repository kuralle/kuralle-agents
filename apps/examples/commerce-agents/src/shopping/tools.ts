// The shopping agent's tools, one handler each, over the shared executor frame. The Kuralle
// tools, the host's prefetch reads, and the host's add-to-cart button all execute through
// `ShoppingHandlers.execute`, so a tool result is the same bytes on every path.

import type { AnyTool, ToolContext } from '@kuralle-agents/core';
import { z } from 'zod';
import { clampLimit } from '../common/config.js';
import type { MemoryRuntime } from '../common/memory.js';
import { outcomeError, outcomeOk, type ToolOutcome } from '../common/outcome.js';
import { runPresentation } from '../common/presentation.js';
import { defineCommerceTool, type ExecutorFrame } from '../common/tools.js';
import { NotOffered, Unavailable, type StorefrontBackend } from './backend.js';
import { absentShoppingTools, type ShoppingAgentConfig } from './config.js';
import { STOREFRONT_FENCE } from './fencing.js';
import { gatedAddToCart, gatedRemoveFromCart, gatedUpdateCartItem, rememberOrderItems } from './gates.js';
import { SHOPPING_PRESENTATION_COMPONENTS, type ShoppingComponent, type ShoppingEnrichment } from './presentation.js';
import {
  cartPayload,
  fulfillmentPayload,
  orderPayload,
  ordersPayload,
  policiesPayload,
  productDetailsPayload,
  searchResultText,
} from './serialization.js';
import { shoppingState } from './state.js';
import {
  compact,
  normalizeFilters,
  rememberProducts,
  searchFiltersSchema,
  type ShoppingSessionContext,
  type ShoppingSessionState,
} from './types.js';

const MAX_ORDERS = 20;
const MAX_FULFILLMENT_IDS = 20;
const STATUS_READER = 'the customer';

export interface ShoppingCall {
  session: ShoppingSessionContext;
  state: ShoppingSessionState;
}

export interface ShoppingDeps {
  backend: StorefrontBackend;
  config: ShoppingAgentConfig;
  memory: MemoryRuntime;
  extensions?: readonly ShoppingComponent[];
  /** A deployment's own error mapping, tried before the built-in ladder. */
  domainError?: (error: unknown) => ToolOutcome | null;
  timezone?: string;
}

export const DISPLAYED_TEXT = 'Displayed to the customer.';

export class ShoppingHandlers {
  readonly frame: ExecutorFrame;
  readonly components: readonly ShoppingComponent[];
  private readonly byName = new Map<string, ShoppingComponent>();

  constructor(readonly deps: ShoppingDeps) {
    const absent = absentShoppingTools(deps.config);
    const builtins = SHOPPING_PRESENTATION_COMPONENTS.filter(
      (c) => !absent.has(c.name) && (c.name !== 'present_disclosure' || deps.config.enableDisclosures),
    );
    const names = new Set(builtins.map((c) => c.name));
    for (const extension of deps.extensions ?? []) {
      if (names.has(extension.name)) throw new Error(`presentation extension '${extension.name}' collides with a built-in tool`);
      names.add(extension.name);
    }
    this.components = [...builtins, ...(deps.extensions ?? [])];
    for (const c of this.components) this.byName.set(c.name, c);
    this.frame = {
      fence: STOREFRONT_FENCE,
      unavailableText: (name) => `${name} is temporarily unavailable. Work with what you already have or let the customer know.`,
      domainError: (error) => this.domainError(error),
    };
  }

  callOf(ctx: ToolContext): ShoppingCall {
    return {
      session: {
        sessionId: ctx.session.id,
        userId: ctx.session.userId ?? 'guest',
        now: new Date(),
        timezone: this.deps.timezone,
      },
      state: shoppingState(ctx.session),
    };
  }

  domainError(error: unknown): ToolOutcome | null {
    const mapped = this.deps.domainError?.(error);
    if (mapped) return mapped;
    if (error instanceof Unavailable) {
      const detail = STOREFRONT_FENCE.sanitizeText(error.message, 200) || 'unavailable';
      return outcomeError(`Nothing was added: ${detail}. Tell the customer, offer what the message names as available, and add that only once they choose it.`);
    }
    if (error instanceof NotOffered) {
      const detail = STOREFRONT_FENCE.sanitizeText(error.message, 200) || 'This';
      return outcomeError(`${detail} is not something this store offers; say so plainly.`);
    }
    return null;
  }

  /** Every path runs a handler through here: the domain ladder, then the unavailable text. */
  async execute(name: string, call: ShoppingCall, input: Record<string, unknown>): Promise<ToolOutcome> {
    try {
      return await this.dispatch(name, call, input);
    } catch (error) {
      const mapped = this.domainError(error);
      if (mapped) return mapped;
      console.warn(`[commerce] tool ${name} failed and is reported as unavailable:`, error);
      return outcomeError(this.frame.unavailableText(name));
    }
  }

  private async dispatch(name: string, call: ShoppingCall, input: Record<string, unknown>): Promise<ToolOutcome> {
    const component = this.byName.get(name);
    if (component) return this.present(component, call, input);
    switch (name) {
      case 'search_products':
        return this.searchProducts(call, input);
      case 'get_product_details':
        return this.getProductDetails(call, String(input.product_id ?? ''));
      case 'get_cart':
        return this.fenced(cartPayload(await this.deps.backend.getCart(call.session)));
      case 'add_to_cart':
        return gatedAddToCart(this.gateDeps(call), String(input.product_id ?? ''), Number(input.quantity ?? 1) || 1);
      case 'update_cart_item':
        return gatedUpdateCartItem(this.gateDeps(call), String(input.product_id ?? ''), Number(input.quantity ?? 1) || 1);
      case 'remove_from_cart':
        return gatedRemoveFromCart(this.gateDeps(call), String(input.product_id ?? ''));
      case 'get_preferences':
        return this.fenced(compact({ ...(await this.deps.backend.getPreferences(call.session)) }));
      case 'get_orders':
        return this.getOrders(call, input.limit);
      case 'get_order_status':
        return this.getOrderStatus(call, String(input.order_id ?? ''));
      case 'search_policies': {
        const query = STOREFRONT_FENCE.sanitizeText(String(input.query ?? ''), 200);
        return this.fenced(policiesPayload(await this.deps.backend.searchPolicies(call.session, query)));
      }
      case 'get_fulfillment_options': {
        const ids = (Array.isArray(input.product_ids) ? input.product_ids : []).map(String).slice(0, MAX_FULFILLMENT_IDS);
        return this.fenced(fulfillmentPayload(await this.deps.backend.getFulfillmentOptions(call.session, ids)));
      }
      case 'save_memory':
        return this.deps.memory.save(call.session.userId, call.session.sessionId, input);
      case 'recall_memories':
        return this.deps.memory.recall(call.session.userId, input);
      default:
        return outcomeError(`Unknown tool: ${name}`);
    }
  }

  private gateDeps(call: ShoppingCall) {
    return { backend: this.deps.backend, config: this.deps.config, session: call.session, state: call.state };
  }

  private fenced(payload: unknown): ToolOutcome {
    return outcomeOk(STOREFRONT_FENCE.fencePayload(payload, this.deps.config.maxFencedChars));
  }

  async searchProducts(call: ShoppingCall, input: Record<string, unknown>): Promise<ToolOutcome> {
    const query = STOREFRONT_FENCE.sanitizeText(String(input.query ?? ''), 300);
    const parsedFilters = input.filters ? searchFiltersSchema.safeParse(input.filters) : null;
    if (parsedFilters && !parsedFilters.success) {
      return outcomeError(`search_products arguments were invalid — filters: ${parsedFilters.error.issues.map((i) => i.message).join('; ')}. Adjust and call it again.`);
    }
    const limit = clampLimit(input.limit, this.deps.config.maxSearchResults, this.deps.config.maxSearchResults);
    const products = await this.deps.backend.searchProducts(call.session, query, normalizeFilters(parsedFilters?.data), limit);
    rememberProducts(call.state, products);
    return outcomeOk(searchResultText(query, products, this.deps.config.maxFencedChars));
  }

  async getProductDetails(call: ShoppingCall, productId: string): Promise<ToolOutcome> {
    const details = await this.deps.backend.getProductDetails(call.session, productId);
    if (!details) return outcomeError(`No product with id ${productId}.`);
    // The variants enter provenance with the record, so the cart takes their ids.
    rememberProducts(call.state, [details, ...details.variants]);
    return this.fenced(productDetailsPayload(details));
  }

  async getOrders(call: ShoppingCall, rawLimit: unknown): Promise<ToolOutcome> {
    const limit = clampLimit(rawLimit, 5, MAX_ORDERS);
    const orders = await this.deps.backend.getOrders(call.session, limit);
    rememberOrderItems(call.state, orders);
    return this.fenced(ordersPayload(orders));
  }

  async getOrderStatus(call: ShoppingCall, orderId: string): Promise<ToolOutcome> {
    const order = await this.deps.backend.getOrder(call.session, orderId);
    if (!order) return outcomeError(`No order with id ${orderId}.`);
    rememberOrderItems(call.state, [order]);
    return this.fenced(orderPayload(order));
  }

  present(component: ShoppingComponent, call: ShoppingCall, input: unknown): Promise<ToolOutcome> {
    const context: ShoppingEnrichment = {
      backend: this.deps.backend,
      config: this.deps.config,
      session: call.session,
      state: call.state,
      notes: [],
    };
    return runPresentation(component, input, context, DISPLAYED_TEXT);
  }
}

const productId = (role = 'product_id returned by a tool this session.') => z.string().describe(role);

/** The tool list for one deployment: built-ins in a fixed order, less the systems the config
 *  switches off, then the presentation tools, then the deployment's extensions. */
export function buildShoppingTools(handlers: ShoppingHandlers): Record<string, AnyTool> {
  const { config } = handlers.deps;
  const absent = absentShoppingTools(config);
  const tools: Record<string, AnyTool> = {};
  const define = <Shape extends z.ZodRawShape>(spec: {
    name: string;
    description: string;
    input: z.ZodObject<Shape>;
    parallelSafe?: boolean;
  }) => {
    if (absent.has(spec.name)) return;
    tools[spec.name] = defineCommerceTool(
      handlers.frame,
      {
        ...spec,
        run: (args, ctx) => handlers.execute(spec.name, handlers.callOf(ctx), args),
      },
      STATUS_READER,
    );
  };

  define({
    name: 'search_products',
    description:
      'Search the catalog; returns products with id, title, brand, price, rating, and availability; a product with options shows its lowest in-stock price and its options. Use a specific query and put stated constraints in filters. Run one search per distinct item a request names.',
    input: z.object({
      query: z.string().describe("What to look for, in the catalog's vocabulary."),
      filters: searchFiltersSchema.optional(),
      limit: z.number().int().min(1).max(config.maxSearchResults).describe('Maximum results to return.').optional(),
    }),
    parallelSafe: true,
  });
  define({
    name: 'get_product_details',
    description:
      'Full details for one product: description, specs, review highlights, and for a product with options, its variants with their ids, prices, and stock. Use for a question about one product, before comparing finalists or choosing a variant, and for a reference shaped like a catalog id.',
    input: z.object({ product_id: productId('Catalog product_id to look up.') }),
    parallelSafe: true,
  });
  define({
    name: 'get_cart',
    description: 'Current cart contents with quantities and subtotal.',
    input: z.object({}),
    parallelSafe: true,
  });
  define({
    name: 'add_to_cart',
    description:
      'Add a product, or the chosen variant of a product with options, by a product_id a catalog or order tool returned this session; quantity defaults to 1. If the result says the item is unavailable, say so and offer an alternative; add that only once the customer chooses it.',
    input: z.object({
      product_id: productId(),
      quantity: z.number().int().min(1).describe('Units to add; omit for one.').optional(),
    }),
  });
  define({
    name: 'update_cart_item',
    description: 'Set the quantity of an item that is already in the cart.',
    input: z.object({
      product_id: productId('product_id of a line already in the cart.'),
      quantity: z.number().int().min(1).describe('New quantity for the line.'),
    }),
  });
  define({
    name: 'remove_from_cart',
    description: 'Remove an item from the cart.',
    input: z.object({ product_id: productId('product_id of the line to remove.') }),
  });
  define({
    name: 'get_preferences',
    description: "The customer's profile and saved preferences. Usually already in the Session context block; call this only when it is missing there.",
    input: z.object({}),
    parallelSafe: true,
  });
  define({
    name: 'get_orders',
    description: 'Recent orders with status and estimated delivery. Use for a status question that names no order and for a request to buy something again.',
    input: z.object({ limit: z.number().int().min(1).max(MAX_ORDERS).describe('Maximum orders to return.').optional() }),
    parallelSafe: true,
  });
  define({
    name: 'get_order_status',
    description: 'Status, items, and tracking for one order the customer named.',
    input: z.object({ order_id: z.string().describe('Order id to look up.') }),
    parallelSafe: true,
  });
  define({
    name: 'search_policies',
    description: "Search the store's own terms and help content: returns, shipping, warranties, membership, fees, and the buying guides.",
    input: z.object({ query: z.string().describe('The term or topic to look up.') }),
    parallelSafe: true,
  });
  define({
    name: 'get_fulfillment_options',
    description: "Delivery and pickup options, with their dates, for given products at the customer's location.",
    input: z.object({ product_ids: z.array(z.string()).max(MAX_FULFILLMENT_IDS).describe('product_ids to quote options for.') }),
    parallelSafe: true,
  });
  define({
    name: 'save_memory',
    description:
      'Save a durable fact about the customer when they ask you to remember something or state a standing rule about how they shop. An ask to remember is the memory-personalization flow, and its skill says how the fact is worded: read it in the same round. Save the need an item reveals, never product or policy text.',
    input: z.object({
      key: z.string().max(64).describe('Topic key; reuse an existing key to replace its value.'),
      value: z.string().max(200).describe('The fact, worded to stand on its own later.'),
      category: z.enum(['preference', 'constraint', 'context']).describe('constraint for a rule picks must respect; else preference or context.').optional(),
    }),
  });
  define({
    name: 'recall_memories',
    description:
      "Search the customer's saved facts that are not in the Session context block: older preferences, sizes, past recipients, recurring needs. Use it when such a fact would change your recommendation.",
    input: z.object({ topic: z.string().max(100).describe('Topic to search for, in a few words.') }),
    parallelSafe: true,
  });

  for (const component of handlers.components) {
    tools[component.name] = defineCommerceTool(
      handlers.frame,
      {
        name: component.name,
        description: component.description,
        input: component.payload,
        presentation: true,
        parallelSafe: true,
        run: (args, ctx) => handlers.present(component, handlers.callOf(ctx), args),
      },
      STATUS_READER,
    );
  }
  return tools;
}
