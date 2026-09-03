// `present_plan_comparison`: the side-by-side plan matrix. The model names the plans, the
// dimensions, and the judgment (fit notes, a recommendation); every cell is filled here from
// the catalog records the session has seen.

import { z } from 'zod';
import { PresentationValueError } from '../../common/presentation.js';
import type { ShoppingComponent } from '../../shopping/presentation.js';
import { compact } from '../../shopping/types.js';

const DIMENSION_LABELS: Record<string, string> = {
  data_allowance_gb: 'High-speed data',
  hotspot_gb: 'Hotspot data',
  video_quality: 'Video streaming',
  intl_roaming: 'International roaming',
  contract_term: 'Contract',
  network_priority: 'Network priority',
  deprioritization_threshold_gb: 'Full speed up to',
  streaming_perk: 'Streaming perk',
  price_guarantee: 'Price guarantee',
  speed_tier: 'Speed',
  typical_download_mbps: 'Typical download',
  typical_latency_ms: 'Typical latency',
  data_cap: 'Data cap',
  equipment_fee: 'Equipment fee',
  install: 'Installation',
};

const UNITS: Record<string, string> = {
  data_allowance_gb: 'GB',
  hotspot_gb: 'GB',
  deprioritization_threshold_gb: 'GB',
  typical_download_mbps: 'Mbps',
  typical_latency_ms: 'ms',
};

const ALIASES: Record<string, string> = {
  data: 'data_allowance_gb',
  high_speed_data: 'data_allowance_gb',
  data_allowance: 'data_allowance_gb',
  allowance: 'data_allowance_gb',
  hotspot: 'hotspot_gb',
  hotspot_data: 'hotspot_gb',
  tethering: 'hotspot_gb',
  video: 'video_quality',
  video_streaming: 'video_quality',
  streaming: 'streaming_perk',
  streaming_perks: 'streaming_perk',
  perks: 'streaming_perk',
  roaming: 'intl_roaming',
  international: 'intl_roaming',
  international_roaming: 'intl_roaming',
  premium_data: 'deprioritization_threshold_gb',
  deprioritization: 'deprioritization_threshold_gb',
  priority: 'network_priority',
  contract: 'contract_term',
  price_lock: 'price_guarantee',
  guarantee: 'price_guarantee',
  speed: 'speed_tier',
  download: 'typical_download_mbps',
  latency: 'typical_latency_ms',
  equipment: 'equipment_fee',
  installation: 'install',
};

function normalizeKey(raw: string): string {
  const key = raw.trim().toLowerCase().replace(/-/g, '_').replace(/ /g, '_');
  return ALIASES[key] ?? key;
}

function formatValue(key: string, raw: string | undefined): string {
  if (raw === undefined || raw === '') return '—';
  const value = raw.trim();
  const unit = UNITS[key];
  if (unit && /^\d+(\.\d+)?$/.test(value)) {
    if (value === '0' || value === '0.0') return key === 'hotspot_gb' ? 'None' : `0 ${unit}`;
    return `${value} ${unit}`;
  }
  if (value.toLowerCase() === 'unlimited') return 'Unlimited';
  if (value.toLowerCase() === 'none') return '—';
  return value;
}

export const planMatrixPayload = z.object({
  title: z.string().max(80).optional(),
  plan_ids: z.array(z.string()).min(2).max(4),
  dimension_keys: z
    .array(z.string())
    .max(6)
    .describe(
      'Attribute keys to compare, exactly as they appear in search results. Mobile plans: data_allowance_gb, hotspot_gb, video_quality, intl_roaming, network_priority, deprioritization_threshold_gb, streaming_perk, price_guarantee, contract_term. Home internet: speed_tier, typical_download_mbps, typical_latency_ms, data_cap, equipment_fee, install. Price is always shown — don\'t list it.',
    )
    .optional(),
  annotations: z.array(z.object({ plan_id: z.string(), best_for: z.string().max(80).optional() })).max(4).optional(),
  recommended_plan_id: z.string().optional(),
});

export const planMatrixExtension: ShoppingComponent<z.infer<typeof planMatrixPayload>> = {
  name: 'present_plan_comparison',
  component: 'plan_matrix',
  description:
    "Show a side-by-side feature matrix of 2-4 service plans (mobile or home internet). Use for plan-vs-plan decisions; for devices use present_comparison instead. Pass plan product_ids from this session's search results and the attribute keys to compare — the UI fills in every price and feature value from the catalog. You may add a short 'best for' note per plan and recommend one.",
  payload: planMatrixPayload,
  enrich: async (payload, context) => {
    const plans = payload.plan_ids.map((id) => context.state.seen_products[id]).filter((p): p is NonNullable<typeof p> => Boolean(p));
    if (plans.length < 2) {
      throw new PresentationValueError("A plan matrix needs at least 2 plan_ids that came from this session's catalog results. Search for plans first and pick from the results.");
    }
    const surviving = new Set(plans.map((p) => p.product_id));
    const rows: Array<{ key: string; label: string; values: string[] }> = [
      {
        key: 'price',
        label: 'Price',
        values: plans.map((plan) => (plan.attributes.price_unit === 'per_month' ? `$${plan.price}/mo` : `$${plan.price}`)),
      },
    ];
    const seenKeys = new Set<string>();
    for (const rawKey of payload.dimension_keys ?? []) {
      const key = normalizeKey(rawKey);
      if (key === 'price' || key === 'price_unit' || key === 'price_qualifier' || seenKeys.has(key)) continue;
      seenKeys.add(key);
      const values = plans.map((plan) => formatValue(key, plan.attributes[key]));
      if (values.every((v) => v === '—')) continue;
      rows.push({ key, label: DIMENSION_LABELS[key] ?? key.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()), values });
    }
    const annotations = (payload.annotations ?? []).filter((a) => surviving.has(a.plan_id)).map((a) => compact({ ...a }));
    const recommended = payload.recommended_plan_id && surviving.has(payload.recommended_plan_id) ? payload.recommended_plan_id : undefined;
    const enriched: Record<string, unknown> = compact({
      plans: plans.map((p) => compact({ ...p })),
      rows,
      annotations,
      title: payload.title,
      recommended_plan_id: recommended,
    });
    // A subscriber's own plan and usage let the columns show a price delta against today's
    // bill and a usage band; a prospect has neither.
    const account = (await context.backend.getAccountContext?.(context.session)) ?? {};
    const current = account.current_plan as Record<string, unknown> | undefined;
    if (current && typeof current === 'object' && current.price_per_month != null) {
      enriched.current_plan = {
        product_id: current.product_id,
        name: current.name,
        price_per_month: current.price_per_month,
        data_allowance_gb: current.data_allowance_gb,
      };
    }
    if (account.recent_usage && typeof account.recent_usage === 'object') enriched.account_usage = account.recent_usage;
    return enriched;
  },
};
