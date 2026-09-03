// ACME (retail): both agents over one catalog with the built-in components only. The
// storefront searches, compares, plans, fills the cart, stages checkout, and keeps memory
// across restarts; the portal shows the morning digest, stages restocks, listing fixes, and
// promotions, applies them from the preview card, and runs the analysis delegate over a
// read-only SQL view of the same state.

import { join, resolve } from 'node:path';
import { InMemoryMemoryStore, JsonFileMemoryStore } from '../../common/memory.js';
import { hostApprovalDefault } from '../../demo/env.js';
import type { VerticalDefinition } from '../../demo/host.js';
import { MemorySeeder } from '../../demo/memorySeed.js';
import type { DemoModels } from '../../demo/model.js';
import { buildMerchantAgent } from '../../merchant/agent.js';
import { merchantConfig } from '../../merchant/config.js';
import { buildShoppingAgent } from '../../shopping/agent.js';
import { shoppingConfig } from '../../shopping/config.js';
import { compact } from '../../shopping/types.js';
import { DATA_DIR, MockRetail } from './mockRetail.js';
import { MockRetailMerchant } from './mockMerchant.js';

export const SKILLS_ROOT = resolve(import.meta.dirname, '../../../skills');
export const IDENTITY = { merchantId: 'acme-retail', operator: 'Avery' };

export function buildRetailShoppingConfig() {
  return shoppingConfig({ brandName: 'ACME', assistantName: 'ACME Assistant', brandVoice: 'professional, warm, and brief' });
}

export function buildRetailMerchantConfig(storeName: string) {
  return merchantConfig({
    brandName: storeName,
    requireHostApproval: hostApprovalDefault(),
    approvalSurface: 'the Approve button on the change preview card',
    // The run_analysis delegate over MockRetailMerchant's read-only SQL view of the fixtures.
    enableAnalysis: process.env.MERCHANT_ANALYSIS_SQL !== '0',
  });
}

export function buildRetailVertical(models: DemoModels): VerticalDefinition {
  const storefront = new MockRetail();
  const shopping = buildShoppingAgent({
    config: buildRetailShoppingConfig(),
    backend: storefront,
    model: models.shopping,
    memoryModel: models.memory,
    memoryStore: new JsonFileMemoryStore(join(DATA_DIR, '.memory-store.json')),
    skillsDir: join(SKILLS_ROOT, 'shopping-agent'),
  });
  const merchantCfg = buildRetailMerchantConfig(storefront.storeName);
  const merchantBackend = new MockRetailMerchant(storefront, merchantCfg, DATA_DIR, IDENTITY.merchantId);
  const merchant = buildMerchantAgent({
    config: merchantCfg,
    backend: merchantBackend,
    identity: IDENTITY,
    model: models.merchant,
    memoryModel: models.memory,
    analysisModel: models.analysis,
    memoryStore: new InMemoryMemoryStore(),
    skillsDir: join(SKILLS_ROOT, 'merchant-agent'),
  });
  return {
    name: 'retail',
    title: 'ACME Retail',
    port: 8000,
    storefront,
    shopping,
    merchantBackend,
    merchant,
    memorySeeder: new MemorySeeder(join(DATA_DIR, 'memory-seed.json'), join(DATA_DIR, '.memory-seeded.json')),
    productDetail: (product) =>
      compact({
        ...product,
        price_intelligence: storefront.priceIntelligence(product.product_id),
        review_aspects: storefront.reviewAspects(product.product_id),
      }),
    overviewExtras: () => ({ trends: merchantBackend.kpiTrends(), trends_prior: merchantBackend.kpiTrends(7, 1), insights: merchantBackend.homeInsights() }),
  };
}
