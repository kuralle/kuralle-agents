// The ticketing state machine: timed holds behind the cart, `remaining()` derived from
// capacity, sales, holds, and offer reservations, FIFO waitlists whose return offers roll on
// expiry, and reversible transfers. Nothing here charges anything. Expiry is swept lazily at
// the top of every public method, so tests drive it through the injected clock.

import { createHash } from 'node:crypto';

export const HOLD_TTL_S = 480;
export const OFFER_CLAIM_WINDOW_S = 600;
export const MAX_TICKETS_PER_EVENT = 8;
export const BARCODE_ROTATION_S = 60;
const SIM_FAN_DEPART_INTERVAL_S = 20;

/** A rule violation; the message is safe to show the caller. */
export class TicketingError extends Error {
  override readonly name: string = 'TicketingError';
}
export class SoldOutError extends TicketingError {
  override readonly name = 'SoldOutError';
}
export class HoldLimitError extends TicketingError {
  override readonly name = 'HoldLimitError';
}
export class OwnershipError extends TicketingError {
  override readonly name = 'OwnershipError';
}
export class NotFoundError extends TicketingError {
  override readonly name = 'NotFoundError';
}
export class StateError extends TicketingError {
  override readonly name = 'StateError';
}

export interface Hold {
  hold_id: string;
  session_id: string;
  user_id: string;
  product_id: string;
  quantity: number;
  expires_at: Date;
}

interface WaitlistEntry {
  user_id: string;
  session_id: string;
  product_id: string;
  quantity: number;
  joined_at: Date;
  simulated: boolean;
  departs_at: Date | null;
}

export interface ReturnOffer {
  offer_id: string;
  product_id: string;
  user_id: string;
  quantity: number;
  expires_at: Date;
  status: 'open' | 'claimed' | 'expired';
}

export interface Ticket {
  ticket_id: string;
  owner_id: string;
  product_id: string;
  order_id: string;
  seat: string;
  status: 'active' | 'transfer_pending';
}

export interface Transfer {
  transfer_id: string;
  ticket_ids: string[];
  from_user_id: string;
  recipient: string;
  initiated_at: Date;
  status: 'pending' | 'cancelled';
}

export interface Notification {
  user_id: string;
  text: string;
}

export interface TicketingEngineOptions {
  inventory: Record<string, { capacity: number; sold: number }>;
  tickets: Ticket[];
  eventOf: (productId: string) => string;
  now?: () => Date;
  soldTogetherOf?: (productId: string) => number;
  waitlistSeed?: Record<string, number>;
}

export class TicketingEngine {
  private readonly clock: () => Date;
  private readonly eventOf: (productId: string) => string;
  private readonly soldTogetherOf: (productId: string) => number;
  private readonly rows = new Map<string, { capacity: number; sold: number }>();
  private readonly holds = new Map<string, Hold>();
  private readonly waitlists = new Map<string, WaitlistEntry[]>();
  private readonly offers = new Map<string, ReturnOffer>();
  private readonly transfers = new Map<string, Transfer>();
  private readonly tickets = new Map<string, Ticket>();
  private counter = 0;
  private pendingNotifications: Notification[] = [];

  constructor(options: TicketingEngineOptions) {
    this.clock = options.now ?? (() => new Date());
    this.eventOf = options.eventOf;
    this.soldTogetherOf = options.soldTogetherOf ?? (() => 1);
    for (const [pid, row] of Object.entries(options.inventory)) this.rows.set(pid, { capacity: Number(row.capacity), sold: Number(row.sold) });
    for (const [productId, count] of Object.entries(options.waitlistSeed ?? {})) {
      this.waitlists.set(
        productId,
        Array.from({ length: Math.max(0, count) }, (_, i) => ({
          user_id: `sim-fan-${productId}-${i + 1}`,
          session_id: '',
          product_id: productId,
          quantity: 2,
          joined_at: this.clock(),
          simulated: true,
          departs_at: null,
        })),
      );
    }
    for (const ticket of options.tickets) this.tickets.set(ticket.ticket_id, { ...ticket });
  }

  private nextId(prefix: string): string {
    this.counter += 1;
    return `${prefix}-${String(this.counter).padStart(4, '0')}`;
  }

  now(): Date {
    return this.clock();
  }

  secondsUntil(expiresAt: Date): number {
    return Math.max(0, Math.floor((expiresAt.getTime() - this.clock().getTime()) / 1000));
  }

  sweep(): void {
    const now = this.clock();
    for (const [id, hold] of [...this.holds]) if (hold.expires_at <= now) this.holds.delete(id);
    for (const [pid, entries] of this.waitlists) {
      this.waitlists.set(pid, entries.filter((e) => !(e.simulated && e.departs_at !== null && e.departs_at <= now)));
    }
    for (const offer of [...this.offers.values()]) {
      if (offer.status === 'open' && offer.expires_at <= now) {
        offer.status = 'expired';
        const position = this.pendingNotifications.length;
        const rolled = this.offerNext(offer.product_id, offer.quantity);
        const where = rolled ? 'the tickets went to the next fan on the waitlist' : 'the tickets are back on sale';
        this.pendingNotifications.splice(position, 0, {
          user_id: offer.user_id,
          text: `The return offer for ${offer.product_id} expired unclaimed; ${where}.`,
        });
      }
    }
  }

  collectNotifications(): Notification[] {
    this.sweep();
    const pending = this.pendingNotifications;
    this.pendingNotifications = [];
    return pending;
  }

  /** Open inventory right now: capacity − sold − live holds − open offer reservations. */
  remaining(productId: string): number {
    this.sweep();
    const row = this.rows.get(productId);
    if (!row) return 0;
    let held = 0;
    for (const h of this.holds.values()) if (h.product_id === productId) held += h.quantity;
    let reserved = 0;
    for (const o of this.offers.values()) if (o.product_id === productId && o.status === 'open') reserved += o.quantity;
    return Math.max(0, row.capacity - row.sold - held - reserved);
  }

  capacity(productId: string): number {
    return this.rows.get(productId)?.capacity ?? 0;
  }

  sold(productId: string): number {
    return this.rows.get(productId)?.sold ?? 0;
  }

  waitlistDepth(productId: string): number {
    this.sweep();
    return this.waitlists.get(productId)?.length ?? 0;
  }

  addCapacity(productId: string, quantity: number): void {
    const row = this.rows.get(productId);
    if (!row) throw new NotFoundError(`unknown product ${productId}`);
    if (quantity < 1) throw new StateError('quantity must be at least 1');
    row.capacity += quantity;
  }

  private sessionEventTotal(sessionId: string, eventId: string): number {
    let total = 0;
    for (const h of this.holds.values()) if (h.session_id === sessionId && this.eventOf(h.product_id) === eventId) total += h.quantity;
    return total;
  }

  private checkWholeSets(productId: string, quantity: number): void {
    const unit = Math.max(1, this.soldTogetherOf(productId));
    if (quantity % unit) throw new StateError(`this listing is sold in sets of ${unit} — request a multiple of ${unit}`);
  }

  private holdFor(sessionId: string, productId: string): Hold | undefined {
    for (const hold of this.holds.values()) if (hold.session_id === sessionId && hold.product_id === productId) return hold;
    return undefined;
  }

  /** Create or grow the session's hold on a tier; either restarts the timer. */
  createHold(sessionId: string, userId: string, productId: string, quantity: number): Hold {
    this.sweep();
    if (!this.rows.has(productId)) throw new NotFoundError(`unknown product ${productId}`);
    if (quantity < 1) throw new StateError('quantity must be at least 1');
    this.checkWholeSets(productId, quantity);
    const eventId = this.eventOf(productId);
    if (this.sessionEventTotal(sessionId, eventId) + quantity > MAX_TICKETS_PER_EVENT) {
      throw new HoldLimitError(`per-event limit is ${MAX_TICKETS_PER_EVENT} tickets; the hold was not changed`);
    }
    const left = this.remaining(productId);
    if (left < quantity) {
      if (left === 0) {
        throw new SoldOutError(
          'this tier is sold out — the waitlist is the way in, and joining it happens on the event page, not in chat; point the customer there, or show any fan resale listings for the tier',
        );
      }
      throw new SoldOutError(`only ${left} left in this tier — reduce the quantity`);
    }
    const expires = new Date(this.clock().getTime() + HOLD_TTL_S * 1000);
    const existing = this.holdFor(sessionId, productId);
    if (existing) {
      existing.quantity += quantity;
      existing.expires_at = expires;
      return existing;
    }
    const hold: Hold = { hold_id: this.nextId('hold'), session_id: sessionId, user_id: userId, product_id: productId, quantity, expires_at: expires };
    this.holds.set(hold.hold_id, hold);
    return hold;
  }

  /** Zero releases the hold; growth is checked like `createHold`; any change restarts the timer. */
  setHoldQuantity(sessionId: string, productId: string, quantity: number): void {
    this.sweep();
    const hold = this.holdFor(sessionId, productId);
    if (!hold) return;
    if (quantity <= 0) {
      this.holds.delete(hold.hold_id);
      return;
    }
    this.checkWholeSets(productId, quantity);
    const grow = quantity - hold.quantity;
    const eventTotal = this.sessionEventTotal(sessionId, this.eventOf(productId));
    if (grow > 0 && eventTotal + grow > MAX_TICKETS_PER_EVENT) {
      throw new HoldLimitError(`per-event limit is ${MAX_TICKETS_PER_EVENT} tickets; the hold was not changed`);
    }
    if (grow > 0 && this.remaining(hold.product_id) < grow) throw new SoldOutError(`only ${this.remaining(hold.product_id)} more left in this tier`);
    hold.quantity = quantity;
    hold.expires_at = new Date(this.clock().getTime() + HOLD_TTL_S * 1000);
  }

  releaseHold(sessionId: string, productId: string): void {
    const hold = this.holdFor(sessionId, productId);
    if (hold) this.holds.delete(hold.hold_id);
  }

  releaseHoldById(holdId: string, userId: string): void {
    this.sweep();
    const hold = this.holds.get(holdId);
    if (!hold) throw new NotFoundError('no such hold (it may have expired)');
    if (hold.user_id !== userId) throw new OwnershipError('this hold belongs to a different customer');
    this.holds.delete(holdId);
  }

  releaseSession(sessionId: string): void {
    for (const [id, hold] of [...this.holds]) if (hold.session_id === sessionId) this.holds.delete(id);
  }

  holdsForSession(sessionId: string): Hold[] {
    this.sweep();
    return [...this.holds.values()].filter((h) => h.session_id === sessionId).sort((a, b) => a.hold_id.localeCompare(b.hold_id));
  }

  holdsForUser(userId: string): Hold[] {
    this.sweep();
    return [...this.holds.values()].filter((h) => h.user_id === userId).sort((a, b) => a.hold_id.localeCompare(b.hold_id));
  }

  /** Join a sold-out tier's waitlist and return the 1-based position. */
  joinWaitlist(userId: string, sessionId: string, productId: string, quantity: number): number {
    this.sweep();
    if (!this.rows.has(productId)) throw new NotFoundError(`unknown product ${productId}`);
    if (this.remaining(productId) > 0) throw new StateError('this tier still has open tickets — hold them instead');
    const wanted = Math.max(1, Math.min(quantity, MAX_TICKETS_PER_EVENT));
    this.checkWholeSets(productId, wanted);
    let entries = this.waitlists.get(productId);
    if (!entries) {
      entries = [];
      this.waitlists.set(productId, entries);
    }
    const existingIndex = entries.findIndex((e) => e.user_id === userId);
    if (existingIndex >= 0) {
      entries[existingIndex]!.quantity = wanted;
      return existingIndex + 1;
    }
    entries.push({ user_id: userId, session_id: sessionId, product_id: productId, quantity: wanted, joined_at: this.clock(), simulated: false, departs_at: null });
    let pending = 0;
    for (const entry of entries) {
      if (entry.simulated && entry.departs_at === null) {
        pending += 1;
        entry.departs_at = new Date(this.clock().getTime() + SIM_FAN_DEPART_INTERVAL_S * pending * 1000);
      }
    }
    return entries.length;
  }

  waitlistEntriesFor(userId: string): Array<{ product_id: string; quantity: number; position: number }> {
    this.sweep();
    const found: Array<{ product_id: string; quantity: number; position: number }> = [];
    for (const entries of this.waitlists.values()) {
      entries.forEach((entry, i) => {
        if (entry.user_id === userId) found.push({ product_id: entry.product_id, quantity: entry.quantity, position: i + 1 });
      });
    }
    return found;
  }

  /** Free returned tickets; the first real fan on the waitlist, if any, gets a claim-window offer. */
  recordReturn(productId: string, quantity: number): ReturnOffer | null {
    this.sweep();
    const row = this.rows.get(productId);
    if (!row) throw new NotFoundError(`unknown product ${productId}`);
    const freed = Math.min(quantity, row.sold);
    if (freed < 1) throw new StateError('no sold tickets to return for this tier');
    row.sold -= freed;
    return this.offerNext(productId, freed);
  }

  private offerNext(productId: string, quantity: number): ReturnOffer | null {
    const entries = this.waitlists.get(productId) ?? [];
    const unit = Math.max(1, this.soldTogetherOf(productId));
    while (entries.length) {
      if (entries[0]!.simulated) {
        entries.shift();
        continue;
      }
      const offered = Math.floor(Math.min(quantity, entries[0]!.quantity) / unit) * unit;
      if (offered < 1) return null;
      const entry = entries.shift()!;
      const offer: ReturnOffer = {
        offer_id: this.nextId('offer'),
        product_id: productId,
        user_id: entry.user_id,
        quantity: offered,
        expires_at: new Date(this.clock().getTime() + OFFER_CLAIM_WINDOW_S * 1000),
        status: 'open',
      };
      this.offers.set(offer.offer_id, offer);
      this.pendingNotifications.push({
        user_id: entry.user_id,
        text: `Return offer: ${offer.quantity} ticket(s) for ${productId} just became available for this customer from the waitlist (offer ${offer.offer_id}). The claim window closes in ${OFFER_CLAIM_WINDOW_S / 60} minutes.`,
      });
      return offer;
    }
    return null;
  }

  offersFor(userId: string): ReturnOffer[] {
    this.sweep();
    return [...this.offers.values()].filter((o) => o.user_id === userId && o.status === 'open');
  }

  claimOffer(offerId: string, userId: string, sessionId: string): Hold {
    this.sweep();
    const offer = this.offers.get(offerId);
    if (!offer) throw new NotFoundError('no such offer');
    if (offer.user_id !== userId) throw new OwnershipError('this offer was made to a different customer');
    if (offer.status !== 'open') throw new StateError(`this offer is no longer open (status: ${offer.status})`);
    offer.status = 'claimed';
    try {
      return this.createHold(sessionId, userId, offer.product_id, offer.quantity);
    } catch (error) {
      offer.status = 'open';
      throw error;
    }
  }

  ticketsFor(userId: string): Ticket[] {
    return [...this.tickets.values()].filter((t) => t.owner_id === userId).sort((a, b) => a.ticket_id.localeCompare(b.ticket_id));
  }

  /** An entry code that changes every rotation window; demo-grade, not a credential. */
  barcode(ticketId: string): string {
    const window = Math.floor(this.clock().getTime() / 1000 / BARCODE_ROTATION_S);
    return createHash('sha256').update(`${ticketId}:${window}`).digest('hex').slice(0, 10).toUpperCase();
  }

  initiateTransfer(userId: string, ticketIds: string[], recipient: string): Transfer {
    if (!ticketIds.length) throw new StateError('no tickets given to transfer');
    const tickets: Ticket[] = [];
    for (const ticketId of ticketIds) {
      const ticket = this.tickets.get(ticketId);
      if (!ticket) throw new NotFoundError(`no such ticket ${ticketId}`);
      if (ticket.owner_id !== userId) throw new OwnershipError('that ticket belongs to a different customer');
      if (ticket.status !== 'active') throw new StateError(`ticket ${ticketId} is not transferable (status: ${ticket.status})`);
      tickets.push(ticket);
    }
    const transfer: Transfer = { transfer_id: this.nextId('xfer'), ticket_ids: [...ticketIds], from_user_id: userId, recipient, initiated_at: this.clock(), status: 'pending' };
    this.transfers.set(transfer.transfer_id, transfer);
    for (const ticket of tickets) ticket.status = 'transfer_pending';
    return transfer;
  }

  cancelTransfer(userId: string, transferId: string): Transfer {
    const transfer = this.transfers.get(transferId);
    if (!transfer) throw new NotFoundError('no such transfer');
    if (transfer.from_user_id !== userId) throw new OwnershipError('this transfer was started by a different customer');
    if (transfer.status !== 'pending') throw new StateError(`this transfer is not pending (status: ${transfer.status})`);
    transfer.status = 'cancelled';
    for (const ticketId of transfer.ticket_ids) {
      const ticket = this.tickets.get(ticketId);
      if (ticket && ticket.status === 'transfer_pending') ticket.status = 'active';
    }
    return transfer;
  }

  transfersFor(userId: string): Transfer[] {
    return [...this.transfers.values()].filter((t) => t.from_user_id === userId).sort((a, b) => a.transfer_id.localeCompare(b.transfer_id));
  }
}
