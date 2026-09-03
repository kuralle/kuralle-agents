// `present_itinerary`: the day-by-day trip card. The model supplies the day labels, notes, and
// product ids; the ids resolve to the records this session has seen, and a rendered plan also
// records the trip's night structure on the backend for later cart adds.

import { z } from 'zod';
import { addDays, isoDate, parseIsoDate, utcToday } from '../../common/types.js';
import type { ShoppingComponent } from '../../shopping/presentation.js';
import { compact, type ShoppingSessionState } from '../../shopping/types.js';
import { cancellationDeadline, type TripPlan } from './mockTravel.js';

export const itineraryPayload = z.object({
  title: z.string().max(80),
  days: z
    .array(
      z.object({
        label: z.string().max(80),
        note: z.string().max(280).optional(),
        product_ids: z.array(z.string()).max(6).optional(),
      }),
    )
    .min(1)
    .max(10),
  travel_dates: z.string().max(60).optional(),
});

const DAY_NUMBER = /day\s+(\d+)/i;
const ISO_DATE = /\d{4}-\d{2}-\d{2}/g;
const DAY_PAIR = /(\d{1,2})(?:\s+[A-Za-z]+)?\s*[–—-]\s*(?:[A-Za-z]+\s+)*(\d{1,2})/;
const MONTH_NAMES = 'jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec';
const MONTH_DAY = new RegExp(`\\b(?:(${MONTH_NAMES})[a-z]*\\.?\\s+(\\d{1,2})|(\\d{1,2})\\s+(${MONTH_NAMES})[a-z]*)\\b`, 'gi');
const MONTHS = MONTH_NAMES.split('|');

function parseTripStart(travelDates: string | undefined): Date | null {
  if (!travelDates) return null;
  const iso = travelDates.match(ISO_DATE);
  if (iso) return parseIsoDate(iso[0]!);
  const today = utcToday();
  for (const match of travelDates.matchAll(MONTH_DAY)) {
    const month = MONTHS.indexOf((match[1] ?? match[4] ?? '').toLowerCase().slice(0, 3));
    const day = Number(match[2] ?? match[3]);
    const start = new Date(Date.UTC(today.getUTCFullYear(), month, day));
    if (start.getUTCMonth() !== month) continue;
    // A date well past this year means next year's occurrence.
    return (today.getTime() - start.getTime()) / 86_400_000 <= 30 ? start : new Date(Date.UTC(today.getUTCFullYear() + 1, month, day));
  }
  return null;
}

function parseTripNights(travelDates: string | undefined): number | null {
  if (!travelDates) return null;
  const iso = travelDates.match(ISO_DATE);
  if (iso && iso.length >= 2) {
    const start = parseIsoDate(iso[0]!);
    const end = parseIsoDate(iso[1]!);
    if (!start || !end) return null;
    const nights = Math.round((end.getTime() - start.getTime()) / 86_400_000);
    return nights > 0 && nights <= 30 ? nights : null;
  }
  const pair = DAY_PAIR.exec(travelDates);
  if (pair) {
    const nights = Number(pair[2]) - Number(pair[1]);
    return nights > 0 && nights <= 30 ? nights : null;
  }
  return null;
}

type Day = { label: string; note?: string; products: Record<string, unknown>[] };

/** The trip's span in nights and each stay's nights. Stays introduced on the same day are
 *  alternatives; stays starting on different days split the trip between them. */
function planStructure(days: Day[], travelDates: string | undefined): { plan: TripPlan; parsed: number[]; stayStarts: Record<string, number> } {
  const parsed = days.map((day, i) => {
    const match = DAY_NUMBER.exec(day.label);
    return match ? Number(match[1]) : i + 1;
  });
  const span = parsed.length >= 2 ? Math.max(...parsed) - Math.min(...parsed) : 0;
  const tripNights = span > 0 ? span : parseTripNights(travelDates);
  const stayStarts: Record<string, number> = {};
  days.forEach((day, i) => {
    for (const product of day.products) {
      const attributes = (product.attributes ?? {}) as Record<string, string>;
      const id = String(product.product_id);
      if (attributes.price_unit === 'per_night' && !(id in stayStarts)) stayStarts[id] = parsed[i]!;
    }
  });
  const groupStarts = [...new Set(Object.values(stayStarts))].sort((a, b) => a - b);
  const lastDay = parsed.length ? Math.max(...parsed) : 0;
  const stayNights: Record<string, number> = {};
  groupStarts.forEach((start, index) => {
    const structural = index + 1 < groupStarts.length ? groupStarts[index + 1]! - start : lastDay - start;
    const nights = structural > 0 ? structural : groupStarts.length === 1 ? (tripNights ?? 0) : 0;
    if (nights > 0) for (const [pid, s] of Object.entries(stayStarts)) if (s === start) stayNights[pid] = nights;
  });
  return { plan: { trip_nights: tripNights, stay_nights: stayNights }, parsed, stayStarts };
}

export const presentItinerary: ShoppingComponent<z.infer<typeof itineraryPayload>> = {
  name: 'present_itinerary',
  component: 'itinerary',
  description:
    "Show a day-by-day itinerary for the trip being planned, with the stays, flights, and experiences attached to each day (e.g. 'Day 1 — Arrive in Lisbon'). Use when the user is planning a multi-day trip; pass product_ids from this session's search results — the UI fills in titles and prices from the catalog.",
  payload: itineraryPayload,
  enrich: async (payload, context) => {
    const state: ShoppingSessionState = context.state;
    const days: Day[] = payload.days.map((day) => ({
      label: day.label,
      ...(day.note ? { note: day.note } : {}),
      products: (day.product_ids ?? []).filter((pid) => pid in state.seen_products).map((pid) => compact({ ...state.seen_products[pid]! })),
    }));
    const { plan, parsed, stayStarts } = planStructure(days, payload.travel_dates);
    const backend = context.backend as { noteTripPlan?: (sessionId: string, plan: TripPlan) => void };
    if (backend.noteTripPlan && (plan.trip_nights || Object.keys(plan.stay_nights).length)) backend.noteTripPlan(context.session.sessionId, plan);
    const tripStart = parseTripStart(payload.travel_dates);
    if (tripStart && parsed.length) {
      const firstDay = Math.min(...parsed);
      // A stay's cutoff counts from its check-in day wherever else the plan mentions it.
      days.forEach((day, i) => {
        for (const product of day.products) {
          const attributes = product.attributes as Record<string, string> | undefined;
          if (!attributes || attributes.refundable !== 'yes') continue;
          const startDay = attributes.price_unit === 'per_night' ? (stayStarts[String(product.product_id)] ?? parsed[i]!) : parsed[i]!;
          attributes.free_cancellation_until = cancellationDeadline(product.category as string | undefined, addDays(tripStart, startDay - firstDay));
        }
      });
    }
    return compact({ title: payload.title, travel_dates: payload.travel_dates, days });
  },
};

export { isoDate };
