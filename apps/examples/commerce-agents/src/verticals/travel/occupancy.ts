// `present_occupancy_calendar`: weekly occupancy, pace, and applied rate overrides for the
// supplier's stays over a date window. The model names the stays, the window, and an optional
// caption each; every figure comes from the merchant backend.

import { z } from 'zod';
import { parseIsoDate } from '../../common/types.js';
import { PresentationValueError } from '../../common/presentation.js';
import type { MerchantComponent } from '../../merchant/presentation.js';
import type { MockTravelMerchant } from './mockMerchant.js';

export const occupancyCalendarPayload = z.object({
  listing_ids: z.array(z.string()).min(1).max(6),
  start: z.string().max(10).describe('Window start, YYYY-MM-DD.'),
  end: z.string().max(10).describe('Window end, YYYY-MM-DD.'),
  notes: z.record(z.string(), z.string().max(200)).describe('Optional short caption per listing_id (e.g. why this window matters).').optional(),
});

export function buildOccupancyExtension(backend: MockTravelMerchant): MerchantComponent<z.infer<typeof occupancyCalendarPayload>> {
  return {
    name: 'present_occupancy_calendar',
    component: 'occupancy_calendar',
    description:
      "Show the weekly occupancy and pacing calendar for one or more of the supplier's stays over a date window: nightly rate, midweek and weekend occupancy, on-the-books pace, and any rate override already applied to that window. Use it when discussing date-bound demand or before staging a rate move; pass listing_ids from this session's listing results — the calendar numbers are filled in from the supplier's own data.",
    payload: occupancyCalendarPayload,
    enrich: async (payload) => {
      const start = parseIsoDate(payload.start);
      const end = parseIsoDate(payload.end);
      if (!start || !end) throw new PresentationValueError('start and end must be ISO dates (YYYY-MM-DD) — adjust them and call present_occupancy_calendar again.');
      if (end < start) throw new PresentationValueError('The window end is before its start — swap the dates and try again.');
      const rows = await backend.getOccupancyCalendar(payload.listing_ids, start, end);
      if (!rows.length) {
        throw new PresentationValueError("None of those listing ids are in this supplier's occupancy data. Search the portfolio listings first and use ids from the results.");
      }
      if (rows.every((row) => !(row.weeks as unknown[]).length)) {
        throw new PresentationValueError("The occupancy data doesn't cover that date range. Ask for dates within the supplier's published calendar window instead.");
      }
      const listings = rows.map((row) => {
        const note = payload.notes?.[String(row.listing_id)];
        return note ? { ...row, note: note.slice(0, 200) } : row;
      });
      return { start: payload.start, end: payload.end, grain: 'week', listings };
    },
  };
}
