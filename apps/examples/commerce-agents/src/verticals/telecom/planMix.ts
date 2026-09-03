// `present_plan_mix`: the subscriber base per plan (lines, share, churn, ARPU, per-line
// economics, weekly trend). The model names the plans and an optional caption each; every
// figure comes from the merchant backend.

import { z } from 'zod';
import { PresentationValueError } from '../../common/presentation.js';
import type { MerchantComponent } from '../../merchant/presentation.js';
import type { MockTelecomMerchant } from './mockMerchant.js';

export const planMixPayload = z.object({
  plan_ids: z.array(z.string()).min(1).max(8),
  notes: z.record(z.string(), z.string().max(200)).describe('Optional short caption per plan_id (e.g. why this plan matters now).').optional(),
});

export function buildPlanMixExtension(backend: MockTelecomMerchant): MerchantComponent<z.infer<typeof planMixPayload>> {
  return {
    name: 'present_plan_mix',
    component: 'plan_mix',
    description:
      "Show the subscriber-base panel for one or more of the carrier's plans or home-internet tiers: active lines and share of base, monthly churn, ARPU, wholesale cost and margin per line, and the weekly subscriber trend. Use it when discussing plan mix, churn, or margin, or before staging a plan price or retention move; pass plan_ids from this session's listing results — the panel numbers are filled in from the carrier's own data.",
    payload: planMixPayload,
    enrich: async (payload) => {
      const rows = backend.planMixRows(payload.plan_ids);
      if (!rows.length) {
        throw new PresentationValueError(
          "None of those ids are plans in this carrier's subscriber data. Search the catalog listings first and use plan or home-internet ids from the results.",
        );
      }
      const plans = rows.map((row) => {
        const note = payload.notes?.[String(row.plan_id)];
        return note ? { ...row, note: note.slice(0, 200) } : { ...row };
      });
      return { total_subscribers: backend.totalSubscribers(), grain: 'week', plans };
    },
  };
}
