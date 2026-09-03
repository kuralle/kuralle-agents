// ACME Mobile (telecom): both agents over one carrier catalog. The storefront compares plans
// in a matrix, answers upgrade questions from the signed-in account, shows a plan's service
// facts before it goes in the cart, and stages checkout; the portal reads churn, shows the
// subscriber base per plan, stages plan price moves that state how many lines they touch, and
// applies them from the preview card.

import { join, resolve } from 'node:path';
import { InMemoryMemoryStore } from '../../common/memory.js';
import { hostApprovalDefault } from '../../demo/env.js';
import type { VerticalDefinition } from '../../demo/host.js';
import { MemorySeeder } from '../../demo/memorySeed.js';
import type { DemoModels } from '../../demo/model.js';
import { buildMerchantAgent } from '../../merchant/agent.js';
import { MERCHANT_CONFIG_DEFAULTS, merchantConfig } from '../../merchant/config.js';
import { buildShoppingAgent } from '../../shopping/agent.js';
import { SHOPPING_CONFIG_DEFAULTS, shoppingConfig } from '../../shopping/config.js';
import { DATA_DIR, MockTelecom } from './mockTelecom.js';
import { MockTelecomMerchant } from './mockMerchant.js';
import { planMatrixExtension } from './planMatrix.js';
import { buildPlanMixExtension } from './planMix.js';

export const SKILLS_ROOT = resolve(import.meta.dirname, '../../../skills');
export const IDENTITY = { merchantId: 'acme-mobile', operator: 'Sam' };

// Carrier vocabulary added to the policy-grounding lexicon.
const POLICY_TERMS = [
  'overage', 'roaming', 'data cap', 'deprioritization', 'early termination', 'activation fee', 'plan change', 'upgrade fee',
  'upgrade cost', 'cost to upgrade', 'early upgrade', 'upgrade early', 'trade-in', 'trade in', 'autopay', 'installment', 'price guarantee',
];

// Carrier vocabulary added to the metrics-grounding lexicon.
const METRICS_TERMS = [
  'churn', 'arpu', 'net adds', 'gross adds', 'subscriber', 'subscribers', 'port-in', 'port-ins', 'port-out', 'port-outs', 'plan mix',
  'take rate', 'deactivation', 'deactivations',
];

// Regulated line items the assistant may never stage an edit to; the guardrail matches field
// names exactly, so each item's _usd spelling is listed as well.
const PROTECTED_FIELDS = [
  'activation_fee', 'activation_fee_usd', 'network_compliance_surcharge', 'network_compliance_surcharge_usd', 'regulatory_fee',
  'regulatory_fee_usd', 'price_guarantee',
];

export function buildTelecomShoppingConfig() {
  return shoppingConfig({
    brandName: 'ACME Mobile',
    assistantName: 'ACME Assistant',
    brandVoice: 'plainspoken and precise — explains the bill like a good engineer, allergic to fine-print surprises',
    enableDisclosures: true,
    // The lineup is small and plan comparisons need every plan in one search.
    maxSearchResults: 25,
    policyIntentTerms: [...SHOPPING_CONFIG_DEFAULTS.policyIntentTerms, ...POLICY_TERMS],
  });
}

export function buildTelecomMerchantConfig(storeName: string) {
  return merchantConfig({
    brandName: storeName,
    requireHostApproval: hostApprovalDefault(),
    approvalSurface: 'the Approve button on the change preview card',
    metricsIntentTerms: [...MERCHANT_CONFIG_DEFAULTS.metricsIntentTerms, ...METRICS_TERMS],
    protectedFields: [...MERCHANT_CONFIG_DEFAULTS.protectedFields, ...PROTECTED_FIELDS],
  });
}

export function buildTelecomVertical(models: DemoModels): VerticalDefinition {
  const storefront = new MockTelecom();
  const shopping = buildShoppingAgent({
    config: buildTelecomShoppingConfig(),
    backend: storefront,
    model: models.shopping,
    memoryModel: models.memory,
    memoryStore: new InMemoryMemoryStore(),
    skillsDir: join(SKILLS_ROOT, 'shopping-agent'),
    extensions: [planMatrixExtension],
  });
  const merchantCfg = buildTelecomMerchantConfig(storefront.storeName);
  const merchantBackend = new MockTelecomMerchant(storefront, merchantCfg);
  const merchant = buildMerchantAgent({
    config: merchantCfg,
    backend: merchantBackend,
    identity: IDENTITY,
    model: models.merchant,
    memoryModel: models.memory,
    analysisModel: models.analysis,
    memoryStore: new InMemoryMemoryStore(),
    skillsDir: join(SKILLS_ROOT, 'merchant-agent'),
    extensions: [buildPlanMixExtension(merchantBackend)],
  });
  return {
    name: 'telecom',
    title: 'ACME Mobile',
    port: 8002,
    storefront,
    shopping,
    merchantBackend,
    merchant,
    memorySeeder: new MemorySeeder(join(DATA_DIR, 'memory-seed.json')),
    // Plans and home internet are contracts, so only these categories get a button that skips
    // the conversation and its disclosure step.
    directAddCategories: ['devices', 'add-ons'],
    directAddNote: 'Customer tapped the add-to-order button on {title} ({product_id}), quantity {quantity}.',
    extraRoutes: (app, host) => {
      app.get('/api/account', host.sessions.middleware('/api/session'), async (c) =>
        c.json({ account: await storefront.getAccountContext(host.storefrontContext(c.get('record'))) }),
      );
    },
    overviewExtras: () => ({ today: merchantBackend.todaySnapshot() }),
    portalReads: { '/base': () => merchantBackend.baseOverview() },
  };
}
