// `present_hold`: the card for tickets held on the server timer but not bought. The model
// supplies at most a note; the lines, total, and countdown come from the session's live holds.

import { z } from 'zod';
import { PresentationValueError } from '../../common/presentation.js';
import type { ShoppingComponent } from '../../shopping/presentation.js';
import { cartPayload } from '../../shopping/serialization.js';
import type { MockTicketing } from './mockTicketing.js';
import { HOLD_TTL_S } from './ticketing.js';

export const holdViewPayload = z.object({
  note: z.string().max(200).describe('One optional short line of context above the held lines.').optional(),
});

export const presentHold: ShoppingComponent<z.infer<typeof holdViewPayload>> = {
  name: 'present_hold',
  component: 'hold',
  description:
    'Show the live hold card: every held ticket line, the all-in total, and the real countdown until the seats release. Use it right after add_to_cart places or grows a ticket hold and the customer is pausing (finding a card, still deciding) rather than checking out. Holds are not orders — never present a hold with present_order_status; use checkout only when the customer says they are ready to pay.',
  payload: holdViewPayload,
  enrich: async (payload, context) => {
    const backend = context.backend as MockTicketing;
    const holds = backend.engine.holdsForSession(context.session.sessionId);
    if (!holds.length) {
      throw new PresentationValueError('No hold is running for this session; add the tickets to the cart first (that places the timed hold), then present it.');
    }
    const cart = await backend.getCart(context.session);
    const enriched: Record<string, unknown> = {
      cart: cartPayload(cart),
      hold: { seconds_remaining: Math.min(...holds.map((h) => backend.engine.secondsUntil(h.expires_at))), hold_minutes: HOLD_TTL_S / 60 },
    };
    if (payload.note) enriched.note = payload.note;
    return enriched;
  },
};
