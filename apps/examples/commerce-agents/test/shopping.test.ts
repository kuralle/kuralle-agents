import { describe, expect, test } from 'bun:test';
import { buildShoppingStaticSystem } from '../src/shopping/prompt.js';
import { shoppingConfig } from '../src/shopping/config.js';
import { OPTIONS_GATE, PROVENANCE_GATE } from '../src/shopping/gates.js';
import { emptyShoppingState, type ShoppingSessionState } from '../src/shopping/types.js';
import { buildRetailVertical } from '../src/verticals/retail/index.js';
import { buildShoppingAgent } from '../src/shopping/agent.js';
import { MockRetail } from '../src/verticals/retail/mockRetail.js';
import type { ShoppingCall } from '../src/shopping/tools.js';
import type { DemoModels } from '../src/demo/model.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the gates never call the model
const fakeModel = { modelId: 'fake', provider: 'fake' } as any;
const models: DemoModels = { provider: 'openai', shopping: fakeModel, merchant: fakeModel, memory: fakeModel, analysis: fakeModel, ids: { shopping: 'x', merchant: 'x', memory: 'x', analysis: 'x' } };

function call(userId = 'demo-user', state: ShoppingSessionState = emptyShoppingState()): ShoppingCall {
  return { session: { sessionId: crypto.randomUUID(), userId, now: new Date() }, state };
}

const vertical = buildRetailVertical(models);
const handlers = vertical.shopping.handlers;

describe('shopping prompt', () => {
  test('is byte-identical across builds and reacts only to prompt fields', () => {
    const config = shoppingConfig({ brandName: 'ACME' });
    expect(buildShoppingStaticSystem(config)).toBe(buildShoppingStaticSystem(config));
    expect(buildShoppingStaticSystem(shoppingConfig({ brandName: 'ACME', maxQuantityPerItem: 3 }))).toBe(buildShoppingStaticSystem(config));
    expect(buildShoppingStaticSystem(shoppingConfig({ brandName: 'ACME', enableCart: false }))).not.toContain('checkout stages a summary');
    expect(buildShoppingStaticSystem(shoppingConfig({ brandName: 'ACME', enableCart: false }))).toContain('This store has no a cart or checkout here');
  });

  test('the tool list is a function of the config', () => {
    const noCart = buildShoppingAgent({ config: shoppingConfig({ enableCart: false }), backend: new MockRetail(), model: fakeModel });
    expect(Object.keys(noCart.agent.tools!)).not.toContain('add_to_cart');
    expect(Object.keys(noCart.agent.tools!)).not.toContain('checkout');
    expect(Object.keys(vertical.shopping.agent.tools!)).toContain('checkout');
    expect(Object.keys(vertical.shopping.agent.tools!)).not.toContain('present_disclosure');
  });
});

describe('cart gates', () => {
  test('a cart write needs session provenance', async () => {
    const c = call();
    const held = await handlers.execute('add_to_cart', c, { product_id: 'AR-1202', quantity: 1 });
    expect(held.status).toBe('blocked');
    expect(held.gate).toBe(PROVENANCE_GATE);
    await handlers.execute('search_products', c, { query: 'family tent' });
    const added = await handlers.execute('add_to_cart', c, { product_id: 'AR-1202', quantity: 1 });
    expect(added.status).toBeUndefined();
    expect(added.events?.map((e) => e.name)).toEqual(['cart_update']);
  });

  test('the per-item cap holds to repeated adds and the line count is capped', async () => {
    const c = call();
    await handlers.execute('search_products', c, { query: 'family tent' });
    const first = await handlers.execute('add_to_cart', c, { product_id: 'AR-1202', quantity: 20 });
    expect(first.text).toContain('x20');
    const second = await handlers.execute('add_to_cart', c, { product_id: 'AR-1202', quantity: 20 });
    expect(second.text).toContain('x4 (capped at the per-item limit of 24)');
    const third = await handlers.execute('add_to_cart', c, { product_id: 'AR-1202', quantity: 1 });
    expect(third.status).toBe('error');
    expect(third.text).toContain('per-item limit');
  });

  test('a family is held and pointed at its variants; a variant adds', async () => {
    const c = call();
    await handlers.execute('get_product_details', c, { product_id: 'AR-1008' });
    const held = await handlers.execute('add_to_cart', c, { product_id: 'AR-1008' });
    expect(held.gate).toBe(OPTIONS_GATE);
    expect(held.text).toContain('weight');
    const added = await handlers.execute('add_to_cart', c, { product_id: 'AR-1008-15LB' });
    expect(added.status).toBeUndefined();
    expect(added.text).toContain('AR-1008-15LB x1');
  });

  test('an out-of-stock product is relayed as unavailable', async () => {
    const c = call();
    await handlers.execute('get_product_details', c, { product_id: 'AR-1002' });
    const result = await handlers.execute('add_to_cart', c, { product_id: 'AR-1002' });
    expect(result.status).toBe('error');
    expect(result.text).toContain('Nothing was added: AR-1002 is out of stock');
  });

  test('order items count as provenance for a reorder', async () => {
    const c = call();
    await handlers.execute('get_orders', c, {});
    expect('AR-1304' in c.state.seen_products).toBe(true);
    const added = await handlers.execute('add_to_cart', c, { product_id: 'AR-1304' });
    expect(added.status).toBeUndefined();
  });
});

describe('presentation', () => {
  test('a component with no seen ids is refused; unknown ids are dropped and noted', async () => {
    const c = call();
    const refused = await handlers.execute('present_products', c, { picks: [{ product_id: 'AR-1202' }] });
    expect(refused.gate).toBe(PROVENANCE_GATE);
    await handlers.execute('search_products', c, { query: 'family tent' });
    const shown = await handlers.execute('present_products', c, { picks: [{ product_id: 'AR-1202', reason: 'roomy' }, { product_id: 'NOPE' }] });
    expect(shown.status).toBeUndefined();
    expect(shown.text).toContain('Skipped unknown product_ids not seen in this session: NOPE.');
    const ui = shown.events?.find((e) => e.name === 'ui')?.data as { component: string; payload: { items: unknown[] } };
    expect(ui.component).toBe('products');
    expect(ui.payload.items).toHaveLength(1);
  });

  test('checkout renders the cart and charges nothing', async () => {
    const c = call();
    const empty = await handlers.execute('checkout', c, {});
    expect(empty.status).toBe('error');
    await handlers.execute('search_products', c, { query: 'family tent' });
    await handlers.execute('add_to_cart', c, { product_id: 'AR-1202' });
    const staged = await handlers.execute('checkout', c, { note: 'check the size' });
    const ui = staged.events?.find((e) => e.name === 'ui')?.data as { component: string; payload: { cart: { item_count: number } } };
    expect(ui.component).toBe('checkout');
    expect(ui.payload.cart.item_count).toBe(1);
  });

  test('suggestions are sanitized and an empty set is invalid', async () => {
    const c = call();
    const ok = await handlers.execute('present_suggestions', c, { suggestions: [' Compare the two ', '​'] });
    const ui = ok.events?.find((e) => e.name === 'ui')?.data as { payload: { suggestions: string[] } };
    expect(ui.payload.suggestions).toEqual(['Compare the two']);
    const bad = await handlers.execute('present_suggestions', c, { suggestions: ['​'] });
    expect(bad.status).toBe('error');
  });
});

describe('grounding rules', () => {
  test('an order question prefetches orders; a seen id does not re-ground', () => {
    const rules = vertical.shopping.grounding;
    const state = emptyShoppingState();
    const orders = rules.find((r) => r.name === 'orders')!;
    expect(orders.fires(vertical.shopping.config, 'where is my order?', state)).toEqual({});
    const catalog = rules.find((r) => r.name === 'catalog')!;
    expect(catalog.fires(vertical.shopping.config, 'tell me about ar-1008', state)).toEqual({ product_id: 'ar-1008' });
    state.seen_products['AR-1008'] = { product_id: 'AR-1008', title: 't', price: 1, currency: 'USD', labels: [], attributes: {}, in_stock: true, options: {}, option_values: {} };
    expect(catalog.fires(vertical.shopping.config, 'tell me about ar-1008', state)).toBeNull();
  });
});
