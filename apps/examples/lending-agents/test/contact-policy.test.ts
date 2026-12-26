import { describe, expect, test } from 'vitest';
import { decideContact, type ContactPreferences } from '../src/platform/contact-policy.js';
import { inIndia } from './support.js';

const rules = { startHour: 8, endHour: 19, maxPerDay: 1 };
const open: ContactPreferences = { timeZone: 'Asia/Kolkata', stopAutomatedMessages: false, pausedUntil: null, preferredHours: null };
const decide = (now: Date, preferences: Partial<ContactPreferences> = {}, extra: { sentToday?: number; requestedByCustomer?: boolean } = {}) =>
  decideContact({ now, rules, preferences: { ...open, ...preferences }, sentToday: 0, requestedByCustomer: false, ...extra });
const nextDay = (at: Date, days = 1) => new Date(at.getTime() + days * 86_400_000);

describe('contact policy', () => {
  test.each([
    ['at 08:00', inIndia(8), { action: 'send' }],
    ['at 18:59', inIndia(18, 59), { action: 'send' }],
    ['at 07:59', inIndia(7, 59), { action: 'wait', until: inIndia(8) }],
    ['at 19:00', inIndia(19), { action: 'wait', until: nextDay(inIndia(8)) }],
  ])('permitted hours: %s', (_, now, decision) => {
    expect(decide(now)).toEqual(decision);
  });

  test('hours the customer prefers narrow the permitted hours', () => {
    expect(decide(inIndia(11), { preferredHours: { from: 17, to: 23 } })).toEqual({ action: 'wait', until: inIndia(17) });
    expect(decide(inIndia(19, 30), { preferredHours: { from: 17, to: 23 } })).toEqual({ action: 'wait', until: nextDay(inIndia(17)) });
  });

  test('a pause holds until its date', () => {
    expect(decide(inIndia(11), { pausedUntil: '2027-01-08' })).toEqual({ action: 'wait', until: nextDay(inIndia(8), 4) });
  });

  test('the daily limit moves contact to the next day', () => {
    expect(decide(inIndia(11), {}, { sentToday: 1 })).toEqual({ action: 'wait', until: nextDay(inIndia(8)) });
  });

  test('a message the customer asked for may go out in the evening, unless they have since stopped messages', () => {
    expect(decide(inIndia(21), {}, { requestedByCustomer: true, sentToday: 3 })).toEqual({ action: 'send' });
    expect(decide(inIndia(21), { stopAutomatedMessages: true }, { requestedByCustomer: true })).toMatchObject({ action: 'skip' });
  });
});
