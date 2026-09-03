import { describe, expect, test } from 'bun:test';
import { emptyMerchantState } from '../src/merchant/types.js';
import { emptyShoppingState } from '../src/shopping/types.js';
import { buildVertical, VERTICAL_NAMES, type VerticalName } from '../src/verticals/index.js';
import type { DemoModels } from '../src/demo/model.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the handlers never call the model
const fakeModel = { modelId: 'fake', provider: 'fake' } as any;
const models: DemoModels = { provider: 'openai', shopping: fakeModel, merchant: fakeModel, memory: fakeModel, analysis: fakeModel, ids: { shopping: 'x', merchant: 'x', memory: 'x', analysis: 'x' } };

const QUERIES = { retail: 'family tent', travel: 'stay Lisbon', telecom: 'unlimited plan', entertainment: 'Headliner tickets' } as const;

describe.each([...VERTICAL_NAMES])('%s vertical', (name: VerticalName) => {
  const vertical = buildVertical(name, models);

  test('boots both agents with the ten skills and the built-in tools', () => {
    expect(vertical.storefront.products.size).toBeGreaterThan(0);
    expect(vertical.shopping.skills).toHaveLength(5);
    expect(vertical.merchant.skills).toHaveLength(5);
    const shoppingTools = Object.keys(vertical.shopping.agent.tools!);
    expect(shoppingTools).toEqual(expect.arrayContaining(['search_products', 'add_to_cart', 'checkout', 'present_products', 'present_suggestions', 'save_memory']));
    const merchantTools = Object.keys(vertical.merchant.agent.tools!);
    expect(merchantTools).toEqual(expect.arrayContaining(['get_business_snapshot', 'stage_price_update', 'apply_change', 'present_digest', 'present_change_preview']));
    expect(vertical.merchant.agent.tools!.apply_change!.needsApproval).toBe(false);
  });

  test('a search enters provenance and a presentation call renders from it', async () => {
    const call = { session: { sessionId: crypto.randomUUID(), userId: 'demo-user', now: new Date() }, state: emptyShoppingState() };
    const search = await vertical.shopping.handlers.execute('search_products', call, { query: QUERIES[name], limit: 5 });
    expect(search.text).toContain('<storefront_data>');
    const ids = Object.keys(call.state.seen_products);
    expect(ids.length).toBeGreaterThan(0);
    const shown = await vertical.shopping.handlers.execute('present_products', call, { picks: [{ product_id: ids[0] }] });
    expect(shown.status).toBeUndefined();
    expect(shown.events?.[0]?.name).toBe('ui');
  });

  test('the portal reads ground and a staged change previews', async () => {
    const call = { session: { sessionId: crypto.randomUUID(), merchantId: vertical.merchant.identity.merchantId, operator: vertical.merchant.identity.operator, now: new Date() }, state: emptyMerchantState() };
    const snapshot = await vertical.merchant.handlers.execute('get_business_snapshot', call, {});
    expect(snapshot.text).toContain('<merchant_data>');
    expect(call.state.latest_snapshot).not.toBeNull();
    const listings = await vertical.merchant.handlers.execute('search_listings', call, { query: '', limit: 3 });
    expect(listings.status).toBeUndefined();
    const listingId = Object.keys(call.state.seen_listings)[0]!;
    const context = await vertical.merchantBackend.getPricingContext(call.session, listingId);
    expect(context).not.toBeNull();
    const merchantContext = await vertical.merchantBackend.getMerchantContext?.(call.session);
    expect(merchantContext).toBeTruthy();
  });
});
