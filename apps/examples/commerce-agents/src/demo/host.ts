// One demo API: the storefront routes every vertical's storefront web app calls, and the
// merchant router under /api/merchant, over one Kuralle runtime per role.
//
//   POST   /api/session               bind a session to a demo profile, return its id and name
//   POST   /api/chat                  one turn, streamed as SSE AgentEvents
//   GET    /api/products[/{id}]       catalog reads (public)
//   GET    /api/cart                  the session's cart
//   POST   /api/cart/add              the add-to-cart button, through the same gates as the agent
//   GET    /api/orders                the session user's orders, newest first
//   GET/PATCH/DELETE /api/memory      what is remembered about the session's user
//   POST   /api/reset                 drop the session; optionally re-seed or purge memory
//   GET    /api/health                (public)
//
//   POST   /api/merchant/session      start a session bound to the process's one merchant
//   POST   /api/merchant/chat         one assistant turn, streamed as SSE
//   GET    /api/merchant/overview | /listings[/{id}] | /alerts     the portal widgets' reads
//   POST   /api/merchant/changes/{id}/apply | /discard    the preview card's buttons
//   POST   /api/merchant/approval     resolve a Kuralle approval interrupt (chat-approval mode)
//   GET/DELETE /api/merchant/memory, POST /api/merchant/reset, GET /api/merchant/health

import { createRuntime, type Runtime, type Session } from '@kuralle-agents/core';
import { Hono } from 'hono';
import { MemoryWriteRejected, type MemoryStore } from '../common/memory.js';
import { firstFiringRule } from '../common/grounding.js';
import { loadSession, relayTurn, saveSession, toSse, type AgentEvent } from '../common/turn.js';
import type { MerchantAgentBundle } from '../merchant/agent.js';
import type { MerchantBackend } from '../merchant/backend.js';
import type { ChangeLedger } from '../merchant/changes.js';
import { changeRequested } from '../merchant/grounding.js';
import { STAGING_FOLLOWTHROUGH_REMINDER, turnAttemptedStaging } from '../merchant/gates.js';
import { buildMerchantDynamicContext } from '../merchant/prompt.js';
import { merchantState } from '../merchant/state.js';
import { OPERATOR_KEY, type MerchantCall } from '../merchant/tools.js';
import type { Listing, MerchantSessionContext } from '../merchant/types.js';
import type { ShoppingAgentBundle } from '../shopping/agent.js';
import type { StorefrontBackend } from '../shopping/backend.js';
import { STOREFRONT_FENCE } from '../shopping/fencing.js';
import { OPTIONS_GATE, PROVENANCE_GATE } from '../shopping/gates.js';
import { buildShoppingDynamicContext } from '../shopping/prompt.js';
import { cartPayload } from '../shopping/serialization.js';
import { shoppingState } from '../shopping/state.js';
import type { ShoppingCall } from '../shopping/tools.js';
import { compact, pageContextSchema, type Order, type PageContext, type ProductDetails, type ShoppingSessionContext } from '../shopping/types.js';
import type { DemoModels } from './model.js';
import type { MemorySeeder } from './memorySeed.js';
import { SessionIndex, takeAppEvents, type SessionRecord } from './sessions.js';

export interface DemoStorefront extends StorefrontBackend {
  storeName: string;
  /** The catalog's listing records (plain products and families) for the public catalog routes. */
  products: Map<string, ProductDetails>;
  product(productId: string): ProductDetails | null;
  recentOrders(limit: number): Order[];
  resetSession(sessionId: string): void;
}

export interface DemoMerchant extends MerchantBackend {
  ledger: ChangeLedger;
  allListings(): Listing[];
}

export interface VerticalDefinition {
  name: string;
  title: string;
  port: number;
  storefront: DemoStorefront;
  shopping: ShoppingAgentBundle;
  merchantBackend: DemoMerchant;
  merchant: MerchantAgentBundle;
  memorySeeder: MemorySeeder;
  /** Lets a vertical stamp live state onto catalog reads. */
  productOf?: (productId: string) => ProductDetails | null;
  /** Enriches the product detail payload the storefront page shows; the agent never sees it. */
  productDetail?: (product: ProductDetails) => Record<string, unknown>;
  /** Extra keys on every cart payload. */
  cartExtras?: (record: SessionRecord) => Record<string, unknown>;
  /** Runs ahead of each storefront chat turn (a vertical delivering server-side events). */
  beforeTurn?: (host: DemoHost) => void;
  /** Mounts the vertical's own routes. */
  extraRoutes?: (app: Hono, host: DemoHost) => void;
  /** Only these categories get a button that skips the conversation; every category when unset. */
  directAddCategories?: readonly string[];
  directAddNote?: string;
  overviewExtras?: () => Record<string, unknown>;
  portalReads?: Record<string, () => unknown | Promise<unknown>>;
}

const DEFAULT_ADD_NOTE = 'Customer tapped the add-to-cart button on {title} ({product_id}), quantity {quantity}.';
const HELD_ADD_TEXT: Record<string, string> = {
  [PROVENANCE_GATE]: "Product not in this session's results",
  [OPTIONS_GATE]: "Choose the product's options with the assistant before adding it",
};

function sseResponse(events: AsyncGenerator<AgentEvent, unknown>): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      try {
        for await (const event of events) controller.enqueue(encoder.encode(toSse(event)));
      } catch (error) {
        console.error('[commerce] stream failed:', error);
        controller.enqueue(encoder.encode(toSse({ type: 'error', data: { message: 'An error occurred. Please try again.' } })));
      } finally {
        controller.close();
      }
    },
  });
  return new Response(stream, {
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' },
  });
}

async function safeJson<T>(request: Request): Promise<T> {
  try {
    return (await request.json()) as T;
  } catch {
    return {} as T;
  }
}

export interface DemoHostOptions {
  vertical: VerticalDefinition;
  models: DemoModels;
}

export class DemoHost {
  readonly app = new Hono();
  readonly vertical: VerticalDefinition;
  readonly shoppingRuntime: Runtime;
  readonly merchantRuntime: Runtime;
  readonly sessions = new SessionIndex();
  readonly merchantSessions = new SessionIndex();
  readonly storefrontMemory: MemoryStore;
  readonly merchantMemory: MemoryStore;

  constructor(options: DemoHostOptions) {
    this.vertical = options.vertical;
    const { shopping, merchant } = options.vertical;
    if (!shopping.memory.store || !merchant.memory.store) throw new Error('the demo agents need a memory store');
    this.storefrontMemory = shopping.memory.store;
    this.merchantMemory = merchant.memory.store;
    this.shoppingRuntime = createRuntime({ agents: [shopping.agent], defaultAgentId: shopping.agent.id, defaultModel: options.models.shopping });
    this.merchantRuntime = createRuntime({ agents: [merchant.agent], defaultAgentId: merchant.agent.id, defaultModel: options.models.merchant });
    this.mountStorefront();
    this.mountMerchant();
  }

  async start(): Promise<void> {
    await this.vertical.memorySeeder.seedAtBoot(this.storefrontMemory);
  }

  // ------------------------------------------------------------------
  // Storefront
  // ------------------------------------------------------------------

  storefrontContext(record: SessionRecord, page?: PageContext): ShoppingSessionContext {
    return { sessionId: record.sessionId, userId: record.userId, page, now: new Date() };
  }

  async storefrontCall(record: SessionRecord, page?: PageContext): Promise<{ session: Session; call: ShoppingCall }> {
    const session = await loadSession(this.shoppingRuntime, record.sessionId, record.userId);
    return { session, call: { session: this.storefrontContext(record, page), state: shoppingState(session) } };
  }

  /** One storefront turn: grounding prefetch, the per-request context block, the run, then
   *  memory extraction over the exchange. */
  async *storefrontTurn(record: SessionRecord, message: string, page?: PageContext): AsyncGenerator<AgentEvent, void> {
    const { shopping, storefront } = this.vertical;
    const { session, call } = await this.storefrontCall(record, page);
    const input = message + takeAppEvents(record, 'App events');
    const blocks: string[] = [];
    const firing = firstFiringRule(shopping.grounding, shopping.config, message, call.state);
    if (firing?.rule.prefetchIntro) {
      const outcome = await shopping.handlers.execute(firing.rule.tool, call, firing.args);
      if (!outcome.status) blocks.push(`${firing.rule.prefetchIntro(firing.args)}\n${outcome.text}`);
    }
    const [preferences, facts, cart, account] = await Promise.all([
      storefront.getPreferences(call.session).catch(() => null),
      shopping.memory.tierOne(record.userId),
      shopping.config.enableCart ? storefront.getCart(call.session).catch(() => null) : Promise.resolve(null),
      storefront.getAccountContext ? storefront.getAccountContext(call.session).catch(() => null) : Promise.resolve(null),
    ]);
    blocks.unshift(
      buildShoppingDynamicContext({
        preferences,
        memoryFacts: facts,
        cart,
        page: page ?? { page_type: 'home', extra: {} },
        now: new Date(),
        account,
        accountMaxChars: shopping.config.maxContextChars,
      }),
    );
    await saveSession(this.shoppingRuntime, session);
    const summary = yield* relayTurn(this.shoppingRuntime, {
      sessionId: record.sessionId,
      userId: record.userId,
      agentId: shopping.agent.id,
      input,
      callerInstructions: blocks.join('\n\n'),
    });
    if (summary.text) void shopping.memory.extract(record.userId, record.sessionId, `user: ${message}\nassistant: ${summary.text}`);
  }

  async cartPayload(record: SessionRecord): Promise<Record<string, unknown>> {
    const cart = await this.vertical.storefront.getCart(this.storefrontContext(record));
    return { ...cartPayload(cart), ...(this.vertical.cartExtras?.(record) ?? {}) };
  }

  /** A UI button's add, run through the same gates as the agent's `add_to_cart`. */
  async directAdd(record: SessionRecord, productId: string, quantity: number): Promise<Response> {
    const { shopping, storefront } = this.vertical;
    const product = storefront.product(productId);
    if (!product) return Response.json({ error: 'Product not found' }, { status: 404 });
    if (this.vertical.directAddCategories && !this.vertical.directAddCategories.includes(product.category ?? '')) {
      return Response.json({ error: 'This item is added through the assistant so its terms can be reviewed first.' }, { status: 400 });
    }
    const { session, call } = await this.storefrontCall(record);
    const outcome = await shopping.handlers.execute('add_to_cart', call, { product_id: productId, quantity });
    await saveSession(this.shoppingRuntime, session);
    if (outcome.status) {
      const detail = (outcome.gate && HELD_ADD_TEXT[outcome.gate]) ?? outcome.text;
      return Response.json({ error: `${detail.split('. ')[0]}.` }, { status: 400 });
    }
    const note = this.vertical.directAddNote ?? DEFAULT_ADD_NOTE;
    record.pendingAppEvents.push(
      note
        .replace('{title}', STOREFRONT_FENCE.sanitizeText(product.title, 120))
        .replace('{product_id}', product.product_id)
        .replace('{quantity}', String(quantity)),
    );
    const cart = outcome.events?.find((e) => e.name === 'cart_update')?.data.cart ?? null;
    return Response.json({ ok: true, cart, ...(this.vertical.cartExtras?.(record) ?? {}) });
  }

  private mountStorefront(): void {
    const { app, vertical } = this;
    const { storefront, shopping } = vertical;
    const guard = this.sessions.middleware('/api/session');
    const readProduct = vertical.productOf ?? ((id: string) => storefront.product(id));

    app.post('/api/session', async (c) => {
      const body = await safeJson<{ user_id?: string }>(c.req.raw);
      const record = this.sessions.start(String(body.user_id ?? 'demo-user').slice(0, 64) || 'demo-user');
      const profile = await storefront.getPreferences(this.storefrontContext(record));
      return c.json({ session_id: record.sessionId, user_id: record.userId, name: profile.display_name ?? null, tier: profile.loyalty_tier ?? null });
    });

    app.post('/api/chat', guard, async (c) => {
      const body = await safeJson<{ message?: string; page?: unknown }>(c.req.raw);
      const message = String(body.message ?? '').trim();
      if (!message || message.length > 4000) return c.json({ error: 'message must be 1 to 4000 characters' }, 400);
      const page = body.page ? pageContextSchema.safeParse(body.page) : null;
      vertical.beforeTurn?.(this);
      return sseResponse(this.storefrontTurn(c.get('record'), message, page?.success ? page.data : undefined));
    });

    app.get('/api/products', (c) => {
      const category = c.req.query('category');
      const limit = Math.max(1, Math.min(Number(c.req.query('limit') ?? 24) || 24, 100));
      const products = [...storefront.products.keys()]
        .map((id) => readProduct(id))
        .filter((p): p is ProductDetails => Boolean(p))
        .filter((p) => !category || p.category === category)
        .slice(0, limit)
        .map((p) => {
          const { long_description: _l, specs: _s, review_highlights: _r, variants: _v, ...summary } = p;
          return compact(summary);
        });
      return c.json({ products });
    });

    app.get('/api/products/:id{.+}', (c) => {
      const product = readProduct(c.req.param('id'));
      if (!product) return c.json({ error: 'Product not found' }, 404);
      return c.json(vertical.productDetail ? vertical.productDetail(product) : compact({ ...product }));
    });

    app.get('/api/cart', guard, async (c) => c.json(await this.cartPayload(c.get('record'))));

    app.post('/api/cart/add', guard, async (c) => {
      const body = await safeJson<{ product_id?: string; quantity?: number }>(c.req.raw);
      const productId = String(body.product_id ?? '').slice(0, 80);
      const quantity = Math.max(1, Math.floor(Number(body.quantity ?? 1) || 1));
      if (!productId) return c.json({ error: 'product_id required' }, 400);
      return this.directAdd(c.get('record'), productId, quantity);
    });

    app.get('/api/orders', guard, async (c) => {
      const orders = await storefront.getOrders(this.storefrontContext(c.get('record')), 20);
      return c.json({ orders: orders.map((o) => compact({ ...o })) });
    });

    this.mountMemoryRoutes(app, '/api/memory', guard, this.storefrontMemory, (record) => record.userId, shopping.memory);

    app.post('/api/reset', guard, async (c) => {
      const record = c.get('record');
      const body = await safeJson<{ clear_memory?: boolean; purge_memory?: boolean }>(c.req.raw);
      if (body.purge_memory || body.clear_memory) {
        await this.storefrontMemory.clear(record.userId);
        if (body.clear_memory && !body.purge_memory) await vertical.memorySeeder.reseed(this.storefrontMemory, record.userId);
      }
      this.sessions.reset(record);
      storefront.resetSession(record.sessionId);
      await this.shoppingRuntime.deleteSession(record.sessionId);
      const fresh = this.sessions.start(record.userId);
      return c.json({ ok: true, session_id: fresh.sessionId });
    });

    app.get('/api/health', (c) =>
      c.json({ ok: true, store: storefront.storeName, products: storefront.products.size, skills: shopping.skills.map((s) => s.name) }),
    );

    vertical.extraRoutes?.(app, this);
  }

  // ------------------------------------------------------------------
  // Memory routes, shared by both roles
  // ------------------------------------------------------------------

  private mountMemoryRoutes(
    app: Hono,
    path: string,
    guard: ReturnType<SessionIndex['middleware']>,
    store: MemoryStore,
    subjectOf: (record: SessionRecord) => string,
    memory: ShoppingAgentBundle['memory'],
  ): void {
    app.get(path, guard, async (c) => c.json({ facts: await store.getFacts(subjectOf(c.get('record'))) }));
    app.delete(path, guard, async (c) => {
      const body = await safeJson<{ key?: string }>(c.req.raw);
      const subject = subjectOf(c.get('record'));
      if (body.key) return c.json({ ok: true, deleted: await store.deleteFact(subject, body.key) });
      await store.clear(subject);
      return c.json({ ok: true, cleared: true });
    });
    app.patch(path, guard, async (c) => {
      const body = await safeJson<{ key?: string; value?: string }>(c.req.raw);
      const subject = subjectOf(c.get('record'));
      const existing = (await store.getFacts(subject)).find((f) => f.key === body.key);
      if (!existing) return c.json({ error: 'No such fact' }, 404);
      try {
        const corrected = memory.validate(existing.key, String(body.value ?? ''), existing.category, existing.source_session_id);
        if (!corrected.value) return c.json({ error: 'Value must not be empty' }, 400);
        await store.upsertFacts(subject, [corrected]);
        return c.json({ ok: true, fact: corrected });
      } catch (error) {
        if (error instanceof MemoryWriteRejected) return c.json({ error: error.message }, 400);
        throw error;
      }
    });
  }

  // ------------------------------------------------------------------
  // Merchant portal
  // ------------------------------------------------------------------

  merchantContext(record: SessionRecord): MerchantSessionContext {
    const { identity } = this.vertical.merchant;
    return { sessionId: record.sessionId, merchantId: identity.merchantId, operator: identity.operator, now: new Date() };
  }

  async merchantCall(record: SessionRecord): Promise<{ session: Session; call: MerchantCall }> {
    const session = await loadSession(this.merchantRuntime, record.sessionId, record.userId);
    session.workingMemory[OPERATOR_KEY] = this.vertical.merchant.identity.operator;
    return { session, call: { session: this.merchantContext(record), state: merchantState(session) } };
  }

  async *merchantTurn(record: SessionRecord, message: string): AsyncGenerator<AgentEvent, void> {
    const { merchant, merchantBackend } = this.vertical;
    const { session, call } = await this.merchantCall(record);
    call.state.delegate_calls_this_turn = 0;
    const input = message + takeAppEvents(record, 'Portal events');
    const blocks: string[] = [];
    const firing = firstFiringRule(merchant.grounding, merchant.config, message, call.state);
    if (firing?.rule.prefetchIntro) {
      const outcome = await merchant.handlers.execute(firing.rule.tool, call, firing.args);
      if (!outcome.status) blocks.push(`${firing.rule.prefetchIntro(firing.args)}\n${outcome.text}`);
    }
    const [merchantContext, facts] = await Promise.all([
      merchantBackend.getMerchantContext ? merchantBackend.getMerchantContext(call.session).catch(() => null) : Promise.resolve(null),
      merchant.memory.tierOne(record.userId),
    ]);
    blocks.unshift(buildMerchantDynamicContext({ merchantContext, memoryFacts: facts, now: new Date(), merchantContextMaxChars: merchant.config.maxContextChars }));
    await saveSession(this.merchantRuntime, session);
    const callerInstructions = blocks.join('\n\n');
    const summary = yield* relayTurn(this.merchantRuntime, {
      sessionId: record.sessionId,
      userId: record.userId,
      agentId: merchant.agent.id,
      input,
      callerInstructions,
    });
    let text = summary.text;
    if (!summary.paused && !summary.failed && changeRequested(merchant.config, message) && !turnAttemptedStaging(summary.toolNames)) {
      const followUp = yield* relayTurn(this.merchantRuntime, {
        sessionId: record.sessionId,
        userId: record.userId,
        agentId: merchant.agent.id,
        input: STAGING_FOLLOWTHROUGH_REMINDER,
        callerInstructions,
      });
      text += `\n${followUp.text}`;
    }
    if (text.trim()) void merchant.memory.extract(record.userId, record.sessionId, `user: ${message}\nassistant: ${text.trim()}`);
  }

  /** A click on the preview card is the host's own approval or dismissal, so the id is marked
   *  before the executor runs; neither mark outlives the click. */
  async changeAction(record: SessionRecord, changeId: string, action: 'apply_change' | 'discard_change'): Promise<Response> {
    const { merchant } = this.vertical;
    const { session, call } = await this.merchantCall(record);
    const marks = action === 'apply_change' ? call.state.approved_change_ids : call.state.host_action_change_ids;
    if (!marks.includes(changeId)) marks.push(changeId);
    const outcome = await merchant.handlers.execute(action, call, { change_id: changeId });
    for (const list of [call.state.approved_change_ids, call.state.host_action_change_ids]) {
      const index = list.indexOf(changeId);
      if (index >= 0) list.splice(index, 1);
    }
    await saveSession(this.merchantRuntime, session);
    if (outcome.status === 'error') return Response.json({ error: outcome.text }, { status: 400 });
    if (outcome.status === 'blocked') return Response.json({ ok: false, change: null, reason: outcome.text });
    const verb = action === 'apply_change' ? 'approved and applied' : 'dismissed';
    record.pendingAppEvents.push(`Operator ${verb} change ${changeId} from the preview card.`);
    const change = outcome.events?.find((e) => e.name === 'change_update')?.data.change ?? null;
    return Response.json({ ok: true, change });
  }

  private mountMerchant(): void {
    const { app, vertical } = this;
    const { merchant, merchantBackend, storefront } = vertical;
    const guard = this.merchantSessions.middleware('/api/merchant/session');
    const identity = merchant.identity;

    app.post('/api/merchant/session', (c) => {
      const record = this.merchantSessions.start(identity.merchantId);
      return c.json({ session_id: record.sessionId, merchant_id: identity.merchantId, operator: identity.operator });
    });

    app.post('/api/merchant/chat', guard, async (c) => {
      const body = await safeJson<{ message?: string }>(c.req.raw);
      const message = String(body.message ?? '').trim();
      if (!message || message.length > 4000) return c.json({ error: 'message must be 1 to 4000 characters' }, 400);
      return sseResponse(this.merchantTurn(c.get('record'), message));
    });

    app.post('/api/merchant/approval', guard, async (c) => {
      const record = c.get('record');
      const body = await safeJson<{ request_id?: string; decision?: string; reason?: string }>(c.req.raw);
      if (!body.request_id || (body.decision !== 'approve' && body.decision !== 'deny')) return c.json({ error: 'request_id and decision (approve|deny) required' }, 400);
      const decision = body.decision;
      const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 500) : undefined;
      return sseResponse(
        relayTurn(this.merchantRuntime, {
          sessionId: record.sessionId,
          userId: record.userId,
          agentId: merchant.agent.id,
          signalDelivery: {
            signalId: crypto.randomUUID(),
            requestId: body.request_id,
            name: '__approval',
            decision,
            actor: { id: identity.operator, type: 'user' },
            ...(reason ? { reason } : {}),
          },
        }),
      );
    });

    app.get('/api/merchant/overview', guard, async (c) => {
      const session = this.merchantContext(c.get('record'));
      const [snapshot, alerts, issues, pending] = await Promise.all([
        merchantBackend.getBusinessSnapshot(session),
        merchantBackend.getInventoryAlerts(session),
        merchantBackend.getOrderIssues(session),
        merchantBackend.getPendingChanges(session),
      ]);
      const resolved = merchantBackend.ledger
        .resolved()
        .sort((a, b) => Date.parse(b.applied_at ?? b.discarded_at ?? b.created_at) - Date.parse(a.applied_at ?? a.discarded_at ?? a.created_at));
      return c.json({
        snapshot: compact({ ...snapshot }),
        needs_attention: {
          inventory: alerts.slice(0, 6).map((a) => compact({ ...a })),
          order_issues: issues.slice(0, 6).map((i) => compact({ ...i })),
          pending_changes: pending.slice(0, 6).map((p) => compact({ ...p })),
        },
        recent_orders: storefront.recentOrders(6).map((order) => ({
          order_id: order.order_id,
          status: order.status,
          placed_at: order.placed_at,
          total: order.total,
          items: order.items.reduce((sum, item) => sum + item.quantity, 0),
        })),
        recent_changes: resolved.slice(0, 8).map((r) => compact({ ...r })),
        ...(vertical.overviewExtras?.() ?? {}),
      });
    });

    app.get('/api/merchant/listings', guard, async (c) => {
      const query = c.req.query('query');
      const limit = Math.max(1, Math.min(Number(c.req.query('limit') ?? 100) || 100, 100));
      const results = query ? await merchantBackend.searchListings(this.merchantContext(c.get('record')), query, undefined, 100) : merchantBackend.allListings();
      return c.json({ total: results.length, listings: results.slice(0, limit).map((l) => compact({ ...l })) });
    });

    app.get('/api/merchant/listings/:id{.+}', guard, async (c) => {
      const session = this.merchantContext(c.get('record'));
      const listing = await merchantBackend.getListing(session, c.req.param('id'));
      if (!listing) return c.json({ error: 'Listing not found' }, 404);
      const pricing = await merchantBackend.getPricingContext(session, listing.listing_id);
      return c.json({ listing: compact({ ...listing }), pricing: pricing ? compact({ ...pricing }) : null });
    });

    app.get('/api/merchant/alerts', guard, async (c) => {
      const session = this.merchantContext(c.get('record'));
      return c.json({
        inventory: (await merchantBackend.getInventoryAlerts(session)).map((a) => compact({ ...a })),
        order_issues: (await merchantBackend.getOrderIssues(session)).map((i) => compact({ ...i })),
      });
    });

    for (const [path, read] of Object.entries(vertical.portalReads ?? {})) {
      app.get(`/api/merchant${path}`, guard, async (c) => c.json((await read()) as Record<string, unknown>));
    }

    app.post('/api/merchant/changes/:id{.+}/apply', guard, (c) => this.changeAction(c.get('record'), c.req.param('id'), 'apply_change'));
    app.post('/api/merchant/changes/:id{.+}/discard', guard, (c) => this.changeAction(c.get('record'), c.req.param('id'), 'discard_change'));

    this.mountMemoryRoutes(app, '/api/merchant/memory', guard, this.merchantMemory, (record) => record.userId, merchant.memory);

    app.post('/api/merchant/reset', guard, async (c) => {
      const record = c.get('record');
      const body = await safeJson<{ purge_memory?: boolean }>(c.req.raw);
      if (body.purge_memory) await this.merchantMemory.clear(record.userId);
      this.merchantSessions.reset(record);
      await this.merchantRuntime.deleteSession(record.sessionId);
      const fresh = this.merchantSessions.start(record.userId);
      return c.json({ ok: true, session_id: fresh.sessionId });
    });

    app.get('/api/merchant/health', (c) =>
      c.json({ ok: true, merchant: identity.merchantId, operator: identity.operator, skills: merchant.skills.map((s) => s.name), listings: merchantBackend.allListings().length }),
    );
  }
}
