import { describe, expect, test } from 'bun:test';
import { checkAnalysisSql } from '../src/merchant/analysis.js';
import { ChangeLedger, checkGuardrails, GuardrailViolation } from '../src/merchant/changes.js';
import { merchantConfig } from '../src/merchant/config.js';
import { APPROVAL_GATE, GUARDRAIL_GATE, PROVENANCE_GATE } from '../src/merchant/gates.js';
import { changeRequested } from '../src/merchant/grounding.js';
import { buildMerchantStaticSystem } from '../src/merchant/prompt.js';
import { reconcileChangePreviewCurrency, reconcileChangePreviewWeekdays } from '../src/merchant/presentation.js';
import { emptyMerchantState, type MerchantSessionState } from '../src/merchant/types.js';
import type { MerchantCall } from '../src/merchant/tools.js';
import { buildRetailVertical } from '../src/verticals/retail/index.js';
import type { DemoModels } from '../src/demo/model.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the gates never call the model
const fakeModel = { modelId: 'fake', provider: 'fake' } as any;
const models: DemoModels = { provider: 'openai', shopping: fakeModel, merchant: fakeModel, memory: fakeModel, analysis: fakeModel, ids: { shopping: 'x', merchant: 'x', memory: 'x', analysis: 'x' } };

function call(state: MerchantSessionState = emptyMerchantState()): MerchantCall {
  return { session: { sessionId: crypto.randomUUID(), merchantId: 'acme-retail', operator: 'Avery', now: new Date() }, state };
}

const config = merchantConfig({ brandName: 'ACME' });

describe('guardrails', () => {
  test('caps price moves, restocks, budgets, and protected fields', () => {
    expect(checkGuardrails('price_update', [{ target: 'A', field: 'price', before: 100, after: 130 }], config)).toEqual([
      'price move of 30% on A exceeds the 20% per-change limit',
    ]);
    expect(checkGuardrails('promotion', [{ target: 'A', field: 'promotion_price', before: 100, after: 40 }], config)[0]).toContain('promotion move of 60%');
    expect(checkGuardrails('inventory_action', [{ target: 'A', field: 'stock', before: 3, after: 900 }], config)[0]).toContain('restock of 897 units');
    expect(checkGuardrails('campaign', [{ target: 'C', field: 'budget', before: null, after: 20000 }], config)[0]).toContain('campaign budget of 20000');
    expect(checkGuardrails('listing_update', [{ target: 'A', field: 'tax_category', before: 'a', after: 'b' }], config)[0]).toContain('is protected');
    expect(checkGuardrails('listing_update', [{ target: 'A', field: 'price', before: 1, after: 2 }], config)[0]).toContain('cannot be changed through a listing update');
    expect(checkGuardrails('price_update', [{ target: 'A', field: 'price', before: 100, after: 101 }, { target: 'A', field: 'price', before: 100, after: 102 }], config)[0]).toContain('appears more than once');
  });

  test('the ledger refuses a violating stage and re-checks at apply under the current config', () => {
    const ledger = new ChangeLedger(config);
    expect(() => ledger.stage({ kind: 'price_update', summary: 's', items: [{ target: 'A', field: 'price', before: 100, after: 130 }], actor: 'Avery' })).toThrow(GuardrailViolation);
    const change = ledger.stage({ kind: 'price_update', summary: 's', items: [{ target: 'A', field: 'price', before: 100, after: 110 }], actor: 'Avery' });
    expect(ledger.pending().map((c) => c.change_id)).toEqual([change.change_id]);
    const applied = ledger.apply(change.change_id, 'Avery');
    expect(applied.status).toBe('applied');
    expect(() => ledger.apply(change.change_id, 'Avery')).toThrow('not staged');
  });
});

describe('merchant prompt', () => {
  test('is byte-identical across builds and renders the approval surface', () => {
    const c = merchantConfig({ brandName: 'ACME', approvalSurface: 'the Approve button' });
    expect(buildMerchantStaticSystem(c)).toBe(buildMerchantStaticSystem(c));
    expect(buildMerchantStaticSystem(c)).toContain('the Approve button');
    expect(buildMerchantStaticSystem(merchantConfig({ brandName: 'ACME', maxPriceDeltaPct: 5 }))).toBe(buildMerchantStaticSystem(merchantConfig({ brandName: 'ACME' })));
    expect(buildMerchantStaticSystem(merchantConfig({ brandName: 'ACME', enableAnalysis: true }))).toContain('run_analysis');
  });

  test('a change request is detected by term plus imperative cue, never by an approval verb', () => {
    expect(changeRequested(config, 'Set the price of AR-2102 to $12')).toBe(true);
    expect(changeRequested(config, 'How are the ocean wall decals selling?')).toBe(false);
    expect(changeRequested(config, 'Cut it to $39')).toBe(true);
    expect(changeRequested(config, 'Looks right — approve the restock.')).toBe(false);
  });
});

describe('staged-change gates', () => {
  const vertical = buildRetailVertical(models);
  const handlers = vertical.merchant.handlers;

  test('staging needs listing provenance, apply needs the host mark, the apply writes through', async () => {
    const c = call();
    const held = await handlers.execute('stage_inventory_action', c, { items: [{ listing_id: 'AR-2102', action: 'restock', quantity: 60 }] });
    expect(held.gate).toBe(PROVENANCE_GATE);
    await handlers.execute('search_listings', c, { query: 'AR-2102' });
    const staged = await handlers.execute('stage_inventory_action', c, { items: [{ listing_id: 'AR-2102', action: 'restock', quantity: 60 }], note: 'covers 35 days' });
    expect(staged.status).toBeUndefined();
    expect(staged.events?.map((e) => e.name)).toEqual(['change_update', 'ui']);
    const changeId = Object.keys(c.state.seen_changes)[0]!;
    const unapproved = await handlers.execute('apply_change', c, { change_id: changeId });
    expect(unapproved.gate).toBe(APPROVAL_GATE);
    c.state.approved_change_ids.push(changeId);
    const before = (await vertical.merchantBackend.getListing(c.session, 'AR-2102'))!.stock;
    const applied = await handlers.execute('apply_change', c, { change_id: changeId });
    expect(applied.text).toContain(`Applied ${changeId}`);
    expect((await vertical.merchantBackend.getListing(c.session, 'AR-2102'))!.stock).toBe(before + 60);
    expect(vertical.storefront.product('AR-2102')!.attributes.low_stock).toBeUndefined();
  });

  test('a content edit needs the full record read and refuses a blocked field', async () => {
    const c = call();
    await handlers.execute('search_listings', c, { query: 'AR-2102' });
    const held = await handlers.execute('stage_listing_update', c, { listing_id: 'AR-2102', fields: { short_description: 'x' } });
    expect(held.gate).toBe(PROVENANCE_GATE);
    await handlers.execute('get_listing', c, { listing_id: 'AR-2102' });
    const blocked = await handlers.execute('stage_listing_update', c, { listing_id: 'AR-2102', fields: { price: 9 } });
    expect(blocked.gate).toBe(GUARDRAIL_GATE);
    const staged = await handlers.execute('stage_listing_update', c, { listing_id: 'AR-2102', fields: { material: 'vinyl' } });
    expect(staged.status).toBeUndefined();
  });

  test('a price move past the cap is held and a promotion past its depth too', async () => {
    const c = call();
    await handlers.execute('search_listings', c, { query: 'AR-2104' });
    const held = await handlers.execute('stage_price_update', c, { items: [{ listing_id: 'AR-2104', new_price: 1000 }] });
    expect(held.status).toBe('error');
    expect(held.text).toContain('above the ceiling');
    const deep = await handlers.execute('stage_promotion', c, { name: 'deep', listing_ids: ['AR-2104'], discount_pct: 70, starts: '2026-10-01', ends: '2026-10-07' });
    expect(deep.gate).toBe(GUARDRAIL_GATE);
  });

  test('a family is priced per variant', async () => {
    const c = call();
    await handlers.execute('search_listings', c, { query: 'AR-1008' });
    const held = await handlers.execute('stage_price_update', c, { items: [{ listing_id: 'AR-1008', new_price: 50 }] });
    expect(held.gate).toBe('options');
  });

  test('present_metrics joins from the snapshot and refuses ungrounded picks', async () => {
    const c = call();
    const refused = await handlers.execute('present_metrics', c, { picks: [{ metric: 'sales' }] });
    expect(refused.status).toBe('error');
    await handlers.execute('get_business_snapshot', c, {});
    const shown = await handlers.execute('present_metrics', c, { picks: [{ metric: 'revenue' }, { metric: 'bogus' }] });
    expect(shown.text).toContain('Skipped metrics not returned this session: bogus.');
    const ui = shown.events?.find((e) => e.name === 'ui')?.data as { payload: { metrics: Array<{ metric: string }> } };
    expect(ui.payload.metrics[0]!.metric).toBe('sales');
  });

  test('the analysis query tool accepts one SELECT and refuses everything else', async () => {
    expect(checkAnalysisSql('select 1')).toBeNull();
    expect(checkAnalysisSql('delete from listings')).toContain('SELECT');
    expect(checkAnalysisSql('select 1; select 2')).toContain('single statement');
    expect(checkAnalysisSql('select 1 -- hi')).toContain('comments');
    const table = await vertical.merchantBackend.executeAnalysisQuery!(call().session, 'select count(*) as n from listings');
    expect(table!.columns).toEqual(['n']);
    expect(table!.rows[0]![0]).toBe(vertical.storefront.products.size);
    await expect(vertical.merchantBackend.executeAnalysisQuery!(call().session, 'update listings set price = 1')).rejects.toThrow('refused');
  });

  test('preview reconcilers drop model text that contradicts the record', () => {
    const enriched = { headline: 'Cut to €40', note: 'Runs Sun 3 Oct', change: { currency: 'USD', summary: 'promo 2026-10-01 to 2026-10-07', items: [] } };
    expect(reconcileChangePreviewCurrency(enriched)).toContain('Dropped headline');
    expect(reconcileChangePreviewWeekdays(enriched)).toContain('Dropped note');
    expect(Object.keys(enriched)).toEqual(['change']);
  });
});
