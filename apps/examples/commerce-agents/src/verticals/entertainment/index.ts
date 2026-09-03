// ACME Tickets (entertainment): both agents over one ticketing engine. The storefront maps the
// room, itemizes the all-in price, holds tickets on a server timer, and stages checkout, with
// waitlist, wallet, and transfers on the page; the portal shows each event's pacing, stages
// hold releases, price moves, and promotions, and applies them from the preview card to the
// seats the storefront sells.
//
//   GET    /api/holds                    the session's holds with their expiry times
//   POST   /api/holds/release            release one hold early
//   POST   /api/waitlist/join            join a sold-out tier's waitlist
//   GET    /api/waitlist                 positions and open return offers
//   POST   /api/waitlist/claim           claim a return offer inside its window
//   GET    /api/tickets                  the wallet, with rotating entry codes
//   POST   /api/tickets/transfer         stage a transfer; /cancel takes it back
//   POST   /api/demo/return              demo control: a fan returns tickets (public)

import { join, resolve } from 'node:path';
import type { Hono } from 'hono';
import { InMemoryMemoryStore } from '../../common/memory.js';
import { saveSession } from '../../common/turn.js';
import { hostApprovalDefault } from '../../demo/env.js';
import type { DemoHost, VerticalDefinition } from '../../demo/host.js';
import { MemorySeeder } from '../../demo/memorySeed.js';
import type { DemoModels } from '../../demo/model.js';
import type { SessionRecord } from '../../demo/sessions.js';
import { buildMerchantAgent } from '../../merchant/agent.js';
import { MERCHANT_CONFIG_DEFAULTS, merchantConfig } from '../../merchant/config.js';
import { buildShoppingAgent } from '../../shopping/agent.js';
import { SHOPPING_CONFIG_DEFAULTS, shoppingConfig } from '../../shopping/config.js';
import { STOREFRONT_FENCE } from '../../shopping/fencing.js';
import { rememberProducts } from '../../shopping/types.js';
import { buildEventPacingExtension } from './eventPacing.js';
import { presentHold } from './holdView.js';
import { MockTicketingMerchant } from './mockMerchant.js';
import { DATA_DIR, MockTicketing, ticketingDomainError } from './mockTicketing.js';
import { HOLD_TTL_S, NotFoundError, OFFER_CLAIM_WINDOW_S, OwnershipError, StateError, TicketingError } from './ticketing.js';
import { presentVenueMap } from './venueMap.js';

export const SKILLS_ROOT = resolve(import.meta.dirname, '../../../skills');
export const IDENTITY = { merchantId: 'acme-tickets', operator: 'Jo' };

const POLICY_TERMS = [
  'service fee', 'facility fee', 'processing fee', 'all-in', 'face value', 'hold', 'holds', 'hold timer', 'waitlist',
  'return offer', 'claim window', 'transfer', 'transfers', 'resale', 'value score', 'sold out', 'rescheduled', 'postponed',
  'barcode', 'will-call', 'accessible seating',
];
const METRICS_TERMS = ['sell-through', 'sell through', 'sellthrough', 'pacing', 'pace', 'on-sale', 'on sale', 'gross', 'tickets sold', 'ticket sales', 'waitlist', 'holds', 'allocation', 'tier'];
// The itemized fee lines and the face value: the fee breakdown is a disclosure, and face value
// moves only through the price-update path that keeps the itemization summing to the sticker price.
const PROTECTED_FIELDS = ['service_fee_usd', 'facility_fee_usd', 'processing_fee_usd', 'face_price_usd'];


export function buildEntertainmentShoppingConfig() {
  return shoppingConfig({
    brandName: 'ACME Tickets',
    assistantName: 'ACME Assistant',
    brandVoice: 'knows the room: upfront about fees and about what is left, and never in a hurry to sell',
    enableDisclosures: true,
    maxQuantityPerItem: 8,
    policyIntentTerms: [...SHOPPING_CONFIG_DEFAULTS.policyIntentTerms, ...POLICY_TERMS],
  });
}

export function buildEntertainmentMerchantConfig(storeName: string) {
  return merchantConfig({
    brandName: storeName,
    requireHostApproval: hostApprovalDefault(),
    approvalSurface: 'the Approve button on the change preview card',
    metricsIntentTerms: [...MERCHANT_CONFIG_DEFAULTS.metricsIntentTerms, ...METRICS_TERMS],
    protectedFields: [...MERCHANT_CONFIG_DEFAULTS.protectedFields, ...PROTECTED_FIELDS],
  });
}

const STATUS_OF_ERROR: Array<[new (...args: never[]) => TicketingError, number]> = [
  [OwnershipError, 403],
  [NotFoundError, 404],
  [StateError, 409],
];

function httpError(error: unknown): Response {
  if (!(error instanceof TicketingError)) throw error;
  const status = STATUS_OF_ERROR.find(([kind]) => error instanceof kind)?.[1] ?? 400;
  return Response.json({ error: error.message }, { status });
}

async function safeJson<T>(request: Request): Promise<T> {
  try {
    return (await request.json()) as T;
  } catch {
    return {} as T;
  }
}

export function buildEntertainmentVertical(models: DemoModels): VerticalDefinition {
  const storefront = new MockTicketing();
  const engine = storefront.engine;
  const shopping = buildShoppingAgent({
    config: buildEntertainmentShoppingConfig(),
    backend: storefront,
    model: models.shopping,
    memoryModel: models.memory,
    memoryStore: new InMemoryMemoryStore(),
    skillsDir: join(SKILLS_ROOT, 'shopping-agent'),
    extensions: [presentVenueMap, presentHold],
    domainError: ticketingDomainError,
  });
  const merchantCfg = buildEntertainmentMerchantConfig(storefront.storeName);
  const merchantBackend = new MockTicketingMerchant(storefront, merchantCfg);
  const merchant = buildMerchantAgent({
    config: merchantCfg,
    backend: merchantBackend,
    identity: IDENTITY,
    model: models.merchant,
    memoryModel: models.memory,
    analysisModel: models.analysis,
    memoryStore: new InMemoryMemoryStore(),
    skillsDir: join(SKILLS_ROOT, 'merchant-agent'),
    extensions: [buildEventPacingExtension(merchantBackend)],
  });

  const holdsPayload = (record: SessionRecord): Record<string, unknown> => ({
    hold_minutes: HOLD_TTL_S / 60,
    offer_window_minutes: OFFER_CLAIM_WINDOW_S / 60,
    holds: engine.holdsForSession(record.sessionId).map((hold) => ({
      hold_id: hold.hold_id,
      product_id: hold.product_id,
      quantity: hold.quantity,
      expires_at: hold.expires_at.toISOString(),
      seconds_remaining: engine.secondsUntil(hold.expires_at),
    })),
  });

  /** Queue the engine's proactive notices on every live session of the user they concern. */
  const deliverNotifications = (host: DemoHost): void => {
    for (const note of engine.collectNotifications()) {
      for (const record of host.sessions.sessionsForUser(note.user_id)) record.pendingAppEvents.push(note.text);
    }
  };

  const extraRoutes = (app: Hono, host: DemoHost): void => {
    const guard = host.sessions.middleware('/api/session');

    app.get('/api/holds', guard, (c) => c.json(holdsPayload(c.get('record'))));

    app.post('/api/holds/release', guard, async (c) => {
      const record = c.get('record') as SessionRecord;
      const body = await safeJson<{ hold_id?: string }>(c.req.raw);
      const holdId = String(body.hold_id ?? '').slice(0, 80);
      if (!holdId) return c.json({ error: 'hold_id required' }, 400);
      try {
        engine.releaseHoldById(holdId, record.userId);
      } catch (error) {
        return httpError(error);
      }
      record.pendingAppEvents.push(`Customer released hold ${holdId} early — those tickets are back on sale.`);
      return c.json({ ok: true, ...holdsPayload(record) });
    });

    app.post('/api/waitlist/join', guard, async (c) => {
      const record = c.get('record') as SessionRecord;
      const body = await safeJson<{ product_id?: string; quantity?: number }>(c.req.raw);
      const productId = String(body.product_id ?? '').slice(0, 80);
      const quantity = Math.max(1, Math.min(8, Math.floor(Number(body.quantity ?? 1) || 1)));
      const { call } = await host.storefrontCall(record);
      if (!(productId in call.state.seen_products)) return c.json({ error: "That tier isn't in this session's results; search for the event first." }, 400);
      let position: number;
      try {
        position = engine.joinWaitlist(record.userId, record.sessionId, productId, quantity);
      } catch (error) {
        return httpError(error);
      }
      record.pendingAppEvents.push(`Customer joined the waitlist for ${productId} (quantity ${quantity}) — position ${position} in line.`);
      return c.json({ ok: true, position });
    });

    app.get('/api/waitlist', guard, (c) => {
      const record = c.get('record') as SessionRecord;
      return c.json({
        entries: engine.waitlistEntriesFor(record.userId),
        offers: engine.offersFor(record.userId).map((offer) => ({
          offer_id: offer.offer_id,
          product_id: offer.product_id,
          quantity: offer.quantity,
          expires_at: offer.expires_at.toISOString(),
          seconds_remaining: engine.secondsUntil(offer.expires_at),
        })),
      });
    });

    app.post('/api/waitlist/claim', guard, async (c) => {
      const record = c.get('record') as SessionRecord;
      const body = await safeJson<{ offer_id?: string }>(c.req.raw);
      const offerId = String(body.offer_id ?? '').slice(0, 80);
      if (!offerId) return c.json({ error: 'offer_id required' }, 400);
      let hold;
      try {
        hold = engine.claimOffer(offerId, record.userId, record.sessionId);
      } catch (error) {
        return httpError(error);
      }
      // The server resolved the tier itself, so it becomes provenance for the agent's follow-ups.
      const live = storefront.getLiveProduct(hold.product_id);
      if (live) {
        const { session, call } = await host.storefrontCall(record);
        rememberProducts(call.state, [live]);
        await saveSession(host.shoppingRuntime, session);
      }
      record.pendingAppEvents.push(`Customer claimed return offer ${offerId}: ${hold.quantity} ticket(s) for ${hold.product_id} are now held with the 8-minute timer running.`);
      return c.json({ ok: true, ...holdsPayload(record) });
    });

    /** Stands in for the inventory system's returns feed; acts for no user, so it takes no session. */
    app.post('/api/demo/return', async (c) => {
      const body = await safeJson<{ product_id?: string; quantity?: number }>(c.req.raw);
      const productId = String(body.product_id ?? '');
      const quantity = Math.max(1, Math.min(8, Math.floor(Number(body.quantity ?? 2) || 2)));
      if (!storefront.products.has(productId)) return c.json({ error: 'Product not found' }, 404);
      try {
        engine.recordReturn(productId, quantity);
      } catch (error) {
        return httpError(error);
      }
      deliverNotifications(host);
      return c.json({ ok: true, remaining: engine.remaining(productId) });
    });

    app.get('/api/tickets', guard, (c) => {
      const record = c.get('record') as SessionRecord;
      const recipientOf = new Map<string, string>();
      for (const transfer of engine.transfersFor(record.userId)) {
        if (transfer.status === 'pending') for (const ticketId of transfer.ticket_ids) recipientOf.set(ticketId, transfer.recipient);
      }
      return c.json({
        tickets: engine.ticketsFor(record.userId).map((ticket) => {
          const attributes = storefront.products.get(ticket.product_id)?.attributes;
          return {
            ticket_id: ticket.ticket_id,
            event: attributes ? attributes.event_name : ticket.product_id,
            date: attributes?.event_date,
            venue: attributes?.venue,
            tier: attributes?.tier,
            seat: ticket.seat,
            status: ticket.status,
            entry_code: engine.barcode(ticket.ticket_id),
            entry_code_rotates_s: 60,
            transfer_recipient: recipientOf.get(ticket.ticket_id) ?? null,
          };
        }),
      });
    });

    app.post('/api/tickets/transfer', guard, async (c) => {
      const record = c.get('record') as SessionRecord;
      const body = await safeJson<{ ticket_ids?: string[]; recipient?: string }>(c.req.raw);
      const ticketIds = (Array.isArray(body.ticket_ids) ? body.ticket_ids : []).map(String).slice(0, 4);
      const recipient = String(body.recipient ?? '').trim().slice(0, 80);
      if (!ticketIds.length || !recipient) return c.json({ error: 'ticket_ids (1-4) and recipient required' }, 400);
      let transfer;
      try {
        transfer = engine.initiateTransfer(record.userId, ticketIds, recipient);
      } catch (error) {
        return httpError(error);
      }
      // The recipient is client text and the note enters model context unfenced.
      const safeRecipient = STOREFRONT_FENCE.sanitizeText(transfer.recipient, 80);
      record.pendingAppEvents.push(
        `Customer started transfer ${transfer.transfer_id} of ${transfer.ticket_ids.length} ticket(s) to ${safeRecipient}. It stays pending (and cancelable) until accepted.`,
      );
      return c.json({ ok: true, transfer: { transfer_id: transfer.transfer_id, ticket_ids: transfer.ticket_ids, recipient: transfer.recipient, status: transfer.status } });
    });

    app.post('/api/tickets/transfer/cancel', guard, async (c) => {
      const record = c.get('record') as SessionRecord;
      const body = await safeJson<{ transfer_id?: string }>(c.req.raw);
      const transferId = String(body.transfer_id ?? '').slice(0, 80);
      if (!transferId) return c.json({ error: 'transfer_id required' }, 400);
      let transfer;
      try {
        transfer = engine.cancelTransfer(record.userId, transferId);
      } catch (error) {
        return httpError(error);
      }
      record.pendingAppEvents.push(`Customer cancelled transfer ${transfer.transfer_id} — the tickets are back in their wallet.`);
      return c.json({ ok: true, status: transfer.status });
    });
  };

  return {
    name: 'entertainment',
    title: 'ACME Tickets',
    port: 8003,
    storefront,
    shopping,
    merchantBackend,
    merchant,
    memorySeeder: new MemorySeeder(join(DATA_DIR, 'memory-seed.json')),
    productOf: (id) => storefront.getLiveProduct(id),
    cartExtras: holdsPayload,
    beforeTurn: deliverNotifications,
    extraRoutes,
    directAddNote: 'Customer tapped the hold button on {title} ({product_id}), quantity {quantity} — an 8-minute hold is now running.',
    overviewExtras: () => ({ today: merchantBackend.todaySnapshot() }),
    portalReads: { '/pacing': () => merchantBackend.pacingOverview() },
  };
}
