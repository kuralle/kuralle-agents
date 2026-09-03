// The built-in merchant components: metric picks resolved to the values tools returned this
// session, digest items joined to their listing or change records, and a change preview
// built from the staged record with model text that contradicts it removed.

import { z } from 'zod';
import {
  CHIPS_COMPONENT,
  CHIPS_TOOL,
  PresentationRefused,
  presentSuggestionsPayload,
  type EnrichmentContext,
  type PresentationComponent,
} from '../common/presentation.js';
import { compact } from '../shopping/types.js';
import type { MerchantBackend } from './backend.js';
import type { MerchantAgentConfig } from './config.js';
import type { MerchantSessionContext, MerchantSessionState } from './types.js';

export type MerchantEnrichment = EnrichmentContext<MerchantBackend, MerchantAgentConfig, MerchantSessionContext, MerchantSessionState>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- payload types differ per component
export type MerchantComponent<P = any> = PresentationComponent<P, MerchantBackend, MerchantAgentConfig, MerchantSessionContext, MerchantSessionState>;

export const PREVIEW_TOOL = 'present_change_preview';

const changeId = () => z.string().describe('change_id staged this conversation or listed by get_pending_changes.');

export const presentMetricsPayload = z.object({
  title: z.string().max(80).describe('Short heading for the card.').optional(),
  period: z.string().max(80).describe('Period the figures cover, as queried.').optional(),
  picks: z
    .array(
      z.object({
        metric: z.string().max(60).describe('Measure name as a tool returned it.'),
        note: z.string().max(140).describe('One clause on why this measure matters.').optional(),
      }),
    )
    .min(1)
    .max(8)
    .describe('Measures to show, takeaway first.'),
});

export const DIGEST_KINDS = ['low_stock', 'slow_mover', 'order_issue', 'metric', 'pending_change', 'note'] as const;

export const presentDigestPayload = z.object({
  title: z.string().max(80).describe('Short heading for the digest.').optional(),
  items: z
    .array(
      z.object({
        kind: z.enum(DIGEST_KINDS).describe('Entry type; note for a closing summary line.'),
        ref_id: z.string().max(64).describe('Id of the listing, issue, or change concerned.').optional(),
        headline: z.string().max(120).describe("What is wrong, with the payload's figure."),
        why_it_matters: z.string().max(160).describe('Cost or deadline, and the next action.').optional(),
      }),
    )
    .min(1)
    .max(8)
    .describe('Entries in priority order.'),
});

export const presentChangePreviewPayload = z.object({
  change_id: changeId(),
  headline: z.string().max(120).describe('What the change does, in one line.').optional(),
  note: z.string().max(200).describe('One sentence on why it is safe or worth making.').optional(),
});

// -- present_metrics --------------------------------------------------------------------

const METRIC_ALIASES: Record<string, string> = {
  conversion: 'conversion_rate',
  cvr: 'conversion_rate',
  aov: 'average_order_value',
  avg_order_value: 'average_order_value',
  average_order: 'average_order_value',
  revenue: 'sales',
};

export function resolveCampaignMetric(state: MerchantSessionState, pick: string): Record<string, unknown> | null {
  const text = pick.toLowerCase();
  let best: { length: number; campaign: MerchantSessionState['seen_campaigns'][string] } | null = null;
  for (const campaign of Object.values(state.seen_campaigns)) {
    for (const token of [campaign.campaign_id.toLowerCase(), campaign.name.toLowerCase()]) {
      if (text.includes(token) && (!best || token.length > best.length)) best = { length: token.length, campaign };
    }
  }
  if (!best) return null;
  const { campaign } = best;
  let currency: string | null = campaign.currency;
  let measure: string;
  let value: number | null | undefined;
  if (text.includes('roas') || text.includes('return on ad spend')) {
    measure = 'roas';
    value = campaign.spend && campaign.revenue != null ? Math.round((campaign.revenue / campaign.spend) * 100) / 100 : null;
    currency = null;
  } else if (text.includes('revenue')) {
    measure = 'revenue';
    value = campaign.revenue;
  } else if (text.includes('budget')) {
    measure = 'budget';
    value = campaign.budget;
  } else if (text.includes('spend') || text.includes('spent')) {
    measure = 'spend';
    value = campaign.spend;
  } else {
    return null;
  }
  if (value == null) return null;
  return { metric: `${campaign.name} — ${measure}`, value, change_pct: null, currency };
}

export function resolveAnalysisMetric(state: MerchantSessionState, pick: string): Record<string, unknown> | null {
  const text = pick.toLowerCase();
  let figure: { length: number; value: Record<string, unknown> } | null = null;
  for (const analysis of Object.values(state.seen_analyses)) {
    for (const f of analysis.figures) {
      const label = f.label.toLowerCase();
      if (text.includes(label) && (!figure || label.length > figure.length)) {
        figure = { length: label.length, value: { metric: f.label, value: f.value, change_pct: f.change_pct ?? null, currency: null } };
      }
    }
  }
  if (figure) return figure.value;
  let series: { length: number; value: Record<string, unknown> } | null = null;
  for (const analysis of Object.values(state.seen_analyses)) {
    for (const s of analysis.derived_series) {
      const name = s.metric.toLowerCase();
      if (text.includes(name) && (!series || name.length > series.length)) {
        series = { length: name.length, value: { metric: s.metric, series: compact({ ...s }) } };
      }
    }
  }
  return series?.value ?? null;
}

/** Each pick as a tile from the snapshot, a queried series, a campaign, or an analysis, plus
 *  the picks nothing this session can supply. */
export function resolveMetrics(
  state: MerchantSessionState,
  picks: Array<{ metric: string; note?: string }>,
): { resolved: Record<string, unknown>[]; missing: string[] } {
  const snapshot = state.latest_snapshot;
  const snapshotValues: Record<string, [number | null | undefined, number | null | undefined]> = snapshot
    ? {
        sales: [snapshot.sales, snapshot.sales_change_pct],
        orders: [snapshot.orders, snapshot.orders_change_pct],
        traffic: [snapshot.traffic, snapshot.traffic_change_pct],
        conversion_rate: [snapshot.conversion_rate, snapshot.conversion_change_pct],
        average_order_value: [snapshot.average_order_value, null],
      }
    : {};
  const resolved: Record<string, unknown>[] = [];
  const missing: string[] = [];
  for (const pick of picks) {
    let key = pick.metric.trim().toLowerCase().replace(/ /g, '_');
    const series = state.seen_series[pick.metric] ?? state.seen_series[key];
    const campaign = resolveCampaignMetric(state, pick.metric);
    const analysis = resolveAnalysisMetric(state, pick.metric);
    if (!(key in snapshotValues) && !series && !campaign && !analysis) key = METRIC_ALIASES[key] ?? key;
    const snapshotValue = snapshotValues[key];
    if (snapshotValue && snapshotValue[0] != null) {
      resolved.push({ metric: key, value: snapshotValue[0], change_pct: snapshotValue[1] ?? null, note: pick.note ?? null, currency: snapshot?.currency ?? null });
    } else if (series && series.points.length === 0) {
      missing.push(pick.metric);
    } else if (series) {
      resolved.push({ metric: series.metric, series: compact({ ...series }), note: pick.note ?? null });
    } else if (campaign) {
      resolved.push({ ...campaign, note: pick.note ?? null });
    } else if (analysis) {
      resolved.push({ ...analysis, note: pick.note ?? null });
    } else {
      missing.push(pick.metric);
    }
  }
  return { resolved, missing };
}

function snapshotPeriod(payload: Record<string, unknown>, state: MerchantSessionState): void {
  if (state.latest_snapshot && !payload.period) payload.period = state.latest_snapshot.period;
}

const presentMetrics: MerchantComponent<z.infer<typeof presentMetricsPayload>> = {
  name: 'present_metrics',
  component: 'metrics',
  description:
    "Show measures the tools returned as tiles and trend lines; the portal fills in the values. Name each pick as the tool spelled it, or as a campaign id plus one measure ('<campaign_id> spend', revenue, budget, or roas).",
  payload: presentMetricsPayload,
  enrich: async (payload, context) => {
    const { resolved, missing } = resolveMetrics(context.state, payload.picks);
    if (!resolved.length) {
      throw new PresentationRefused(
        "None of those picks names a measure a tool returned this session (a snapshot figure, a queried series, a campaign, or an analysis figure). Read the figures first (get_business_snapshot, query_metrics, get_campaign_performance), then name each pick as the tool spelled it, or as a campaign id plus one measure ('<campaign_id> spend').",
      );
    }
    if (missing.length) context.notes.push(`Skipped metrics not returned this session: ${missing.join(', ')}.`);
    const enriched: Record<string, unknown> = compact({ title: payload.title, period: payload.period, metrics: resolved });
    snapshotPeriod(enriched, context.state);
    return enriched;
  },
};

// -- present_digest ---------------------------------------------------------------------

function joined(entry: Record<string, unknown>, refId: unknown, state: MerchantSessionState): Record<string, unknown> {
  const id = String(refId ?? '');
  if (id in state.seen_listings) entry.listing = compact({ ...state.seen_listings[id]! });
  if (id in state.seen_changes) entry.change = compact({ ...state.seen_changes[id]! });
  return entry;
}

const presentDigest: MerchantComponent<z.infer<typeof presentDigestPayload>> = {
  name: 'present_digest',
  component: 'digest',
  description:
    'Show the needs-attention digest: alerts, order issues, metric movements, and pending changes, ranked, each with why it matters. Use it when the operator asks for a briefing or what needs attention; refer to items by their ids.',
  payload: presentDigestPayload,
  enrich: async (payload, context) =>
    compact({
      title: payload.title,
      items: payload.items.map((item) => joined(compact({ ...item }), item.ref_id, context.state)),
    }),
};

// -- present_change_preview -------------------------------------------------------------

const CURRENCY_SYMBOLS: Record<string, Set<string>> = {
  $: new Set(['USD', 'CAD', 'AUD', 'NZD', 'SGD', 'HKD', 'MXN']),
  '€': new Set(['EUR']),
  '£': new Set(['GBP']),
  '¥': new Set(['JPY', 'CNY']),
};

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WEEKDAYS_PATTERN = 'mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?';
const MONTHS_PATTERN = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
const WEEKDAY_DATE = new RegExp(
  `\\b(${WEEKDAYS_PATTERN})\\b\\.?,?\\s+(?:(\\d{1,2})\\s+(${MONTHS_PATTERN})\\b|(${MONTHS_PATTERN})\\b\\.?\\s+(\\d{1,2}))\\b`,
  'gi',
);
const ISO_DATE = /\b(\d{4})-(\d{2})-(\d{2})\b/g;
const WEEKDAY_INDEX: Record<string, number> = { mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 0 };

function dropFields(enriched: Record<string, unknown>, offending: (text: string) => boolean): string[] {
  const dropped: string[] = [];
  for (const name of ['headline', 'note']) {
    const text = enriched[name];
    if (typeof text === 'string' && offending(text)) {
      delete enriched[name];
      dropped.push(name);
    }
  }
  return dropped;
}

export function reconcileChangePreviewCurrency(enriched: Record<string, unknown>): string | null {
  const change = enriched.change as Record<string, unknown> | undefined;
  const currency = typeof change?.currency === 'string' ? change.currency : null;
  if (!currency) return null;
  const conflicting = Object.entries(CURRENCY_SYMBOLS)
    .filter(([, codes]) => !codes.has(currency))
    .map(([symbol]) => symbol);
  const dropped = dropFields(enriched, (text) => conflicting.some((symbol) => text.includes(symbol)));
  if (!dropped.length) return null;
  return `Dropped ${dropped.join(' and ')}: amounts on this card must be stated in the change's currency (${currency}). Restate them using the staged change record's own figures.`;
}

function candidateYears(change: Record<string, unknown>): number[] {
  const corpus = [String(change.summary ?? '')];
  for (const item of (change.items as Array<Record<string, unknown>> | undefined) ?? []) {
    for (const value of [item.before, item.after]) if (value) corpus.push(String(value));
  }
  const years = new Set<number>();
  for (const text of corpus) for (const match of text.matchAll(ISO_DATE)) years.add(Number(match[1]));
  if (!years.size) {
    const created = Date.parse(String(change.created_at ?? ''));
    if (!Number.isFinite(created)) return [];
    const year = new Date(created).getUTCFullYear();
    years.add(year);
    years.add(year + 1);
  }
  return [...years].sort((a, b) => a - b);
}

export function reconcileChangePreviewWeekdays(enriched: Record<string, unknown>): string | null {
  const change = enriched.change as Record<string, unknown> | undefined;
  if (!change) return null;
  const years = candidateYears(change);
  if (!years.length) return null;
  const hasWrongWeekday = (text: string): boolean => {
    for (const match of text.matchAll(WEEKDAY_DATE)) {
      const weekday = WEEKDAY_INDEX[match[1]!.toLowerCase().slice(0, 3)]!;
      const month = MONTHS.indexOf((match[3] ?? match[4] ?? '').toLowerCase().slice(0, 3));
      const day = Number(match[2] ?? match[5]);
      let plausible = false;
      for (const year of years) {
        const date = new Date(Date.UTC(year, month, day));
        if (date.getUTCMonth() !== month) continue;
        if (date.getUTCDay() === weekday) {
          plausible = true;
          break;
        }
      }
      if (!plausible) return true;
    }
    return false;
  };
  const dropped = dropFields(enriched, hasWrongWeekday);
  if (!dropped.length) return null;
  return `Dropped ${dropped.join(' and ')}: a weekday named there does not match its date. Derive weekday names from the staged change record's own dates and restate, or state the dates without weekday names.`;
}

const presentChangePreview = (stageShowsPreview: boolean): MerchantComponent<z.infer<typeof presentChangePreviewPayload>> => ({
  name: PREVIEW_TOOL,
  component: 'change_preview',
  description: stageShowsPreview
    ? 'Show the before-and-after card for a change staged or returned by get_pending_changes earlier in the session; the portal fills in the diff, guardrail notes, and margin impact. A stage call shows this card itself; do not call it for a change staged this turn.'
    : 'Show the before-and-after card for one staged change; the portal fills in the diff, guardrail notes, and margin impact. Show every staged change with it before anything is applied.',
  payload: presentChangePreviewPayload,
  enrich: async (payload, context) => {
    const change = context.state.seen_changes[payload.change_id];
    if (!change) throw new PresentationRefused('That change_id was not staged or listed in this session. Stage the change first, then preview it.');
    const enriched: Record<string, unknown> = compact({ ...payload, change: compact({ ...change }) });
    for (const reconcile of [reconcileChangePreviewCurrency, reconcileChangePreviewWeekdays]) {
      const note = reconcile(enriched);
      if (note) context.notes.push(note);
    }
    return enriched;
  },
});

export function presentSuggestionsComponent(chipsAloneCases: string): MerchantComponent<z.infer<typeof presentSuggestionsPayload>> {
  return {
    name: CHIPS_TOOL,
    component: CHIPS_COMPONENT,
    description: `Give the turn its 1-4 chips; it ends the reply. Call it in the same round as the turn's last present_* call, without waiting for that call's result. Alone, after the text, only on a turn with no other present_* call (${chipsAloneCases}).`,
    payload: presentSuggestionsPayload,
  };
}

/** The built-ins in the tool list's order for one deployment config. */
export function merchantPresentationComponents(config: MerchantAgentConfig, chipsAloneCases: string): MerchantComponent[] {
  return [presentMetrics, presentDigest, presentChangePreview(config.stageShowsPreview), presentSuggestionsComponent(chipsAloneCases)];
}
