// ACME Travel: both agents over one date-bound catalog of stays, flights, and experiences.
// The storefront quotes dated searches, lays a trip out day by day, and books the planned
// nights; the portal shows the supplier's weekly occupancy calendar, stages rate moves for a
// date window, and applies them from the preview card.

import { join, resolve } from 'node:path';
import { InMemoryMemoryStore } from '../../common/memory.js';
import { hostApprovalDefault } from '../../demo/env.js';
import type { VerticalDefinition } from '../../demo/host.js';
import { MemorySeeder } from '../../demo/memorySeed.js';
import type { DemoModels } from '../../demo/model.js';
import { buildMerchantAgent } from '../../merchant/agent.js';
import { MERCHANT_CONFIG_DEFAULTS, merchantConfig } from '../../merchant/config.js';
import { buildShoppingAgent } from '../../shopping/agent.js';
import { shoppingConfig } from '../../shopping/config.js';
import { presentItinerary } from './itinerary.js';
import { DATA_DIR, MockTravel } from './mockTravel.js';
import { MockTravelMerchant } from './mockMerchant.js';
import { buildOccupancyExtension } from './occupancy.js';

const SKILLS_ROOT = resolve(import.meta.dirname, '../../../skills');
export const IDENTITY = { merchantId: 'acme-travel', operator: 'Marta' };

// Supplier vocabulary added to the metrics-grounding lexicon.
const METRICS_TERMS = ['occupancy', 'pacing', 'pace', 'room nights', 'nightly rate', 'adr', 'bookings', 'cancellations'];

export function buildTravelShoppingConfig() {
  return shoppingConfig({
    brandName: 'ACME Travel',
    assistantName: 'ACME Assistant',
    brandVoice: 'well-traveled, candid, and allergic to tourist traps',
    domainSearchNotes:
      "Stays and experiences are date-bound: when the traveler has named dates, pass the check-in date as an ISO filters.attributes['travel_date'] on every search — results and prices are quotes for those dates, not catalog constants.",
  });
}

export function buildTravelMerchantConfig(storeName: string) {
  return merchantConfig({
    brandName: storeName,
    requireHostApproval: hostApprovalDefault(),
    approvalSurface: 'the Approve button on the change preview card',
    metricsIntentTerms: [...MERCHANT_CONFIG_DEFAULTS.metricsIntentTerms, ...METRICS_TERMS],
    // Stays price under nightly_rate, so the price-delta caps follow that field and a
    // free-form listing update cannot change it.
    priceBearingFields: [...MERCHANT_CONFIG_DEFAULTS.priceBearingFields, 'nightly_rate'],
    listingUpdateBlockedFields: [...MERCHANT_CONFIG_DEFAULTS.listingUpdateBlockedFields, 'nightly_rate'],
  });
}

export function buildTravelVertical(models: DemoModels): VerticalDefinition {
  const storefront = new MockTravel();
  const shopping = buildShoppingAgent({
    config: buildTravelShoppingConfig(),
    backend: storefront,
    model: models.shopping,
    memoryModel: models.memory,
    memoryStore: new InMemoryMemoryStore(),
    skillsDir: join(SKILLS_ROOT, 'shopping-agent'),
    extensions: [presentItinerary],
  });
  const merchantCfg = buildTravelMerchantConfig(storefront.storeName);
  const merchantBackend = new MockTravelMerchant(storefront, merchantCfg);
  const merchant = buildMerchantAgent({
    config: merchantCfg,
    backend: merchantBackend,
    identity: IDENTITY,
    model: models.merchant,
    memoryModel: models.memory,
    analysisModel: models.analysis,
    memoryStore: new InMemoryMemoryStore(),
    skillsDir: join(SKILLS_ROOT, 'merchant-agent'),
    extensions: [buildOccupancyExtension(merchantBackend)],
  });
  return {
    name: 'travel',
    title: 'ACME Travel',
    port: 8001,
    storefront,
    shopping,
    merchantBackend,
    merchant,
    memorySeeder: new MemorySeeder(join(DATA_DIR, 'memory-seed.json')),
    overviewExtras: () => ({ today: merchantBackend.todaySnapshot() }),
    portalReads: { '/occupancy': () => merchantBackend.occupancyOverview() },
  };
}
