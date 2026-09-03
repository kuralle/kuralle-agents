// `present_event_pacing`: live sell-through per event and tier against the baseline of
// comparable events, with hold buckets and waitlist depth. The model names the events and an
// optional caption each; every figure comes from the engine and the pacing book.

import { z } from 'zod';
import { PresentationValueError } from '../../common/presentation.js';
import type { MerchantComponent } from '../../merchant/presentation.js';
import type { MockTicketingMerchant } from './mockMerchant.js';

export const eventPacingPayload = z.object({
  event_ids: z.array(z.string()).min(1).max(4),
  notes: z.record(z.string(), z.string().max(200)).describe('Optional short caption per event_id (e.g. why this event needs attention).').optional(),
});

export function buildEventPacingExtension(backend: MockTicketingMerchant): MerchantComponent<z.infer<typeof eventPacingPayload>> {
  return {
    name: 'present_event_pacing',
    component: 'event_pacing',
    description:
      "Show the sell-through pacing panel for one or more of the promoter's events: per tier, the live sold/open counts, sell-through against the comparable-events baseline at today's days-to-event, hold and kill buckets, waitlist depth, and the weekly sales history. Use it when discussing how a show is filling or before staging a price step or hold release; pass event_ids from this session's listing results — the panel numbers are filled in from the live engine.",
    payload: eventPacingPayload,
    enrich: async (payload) => {
      const rows = backend.eventPacingRows(payload.event_ids);
      if (!rows.length) {
        throw new PresentationValueError(
          "None of those ids are events in this promoter's pacing book. Search the portfolio listings first and use event ids from the results (the tier listings carry their event_id).",
        );
      }
      const events = rows.map((row) => {
        const note = payload.notes?.[row.event_id as string];
        return note ? { ...row, note: note.slice(0, 200) } : { ...row };
      });
      return { grain: 'week', events };
    },
  };
}
