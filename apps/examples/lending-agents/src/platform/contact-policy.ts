import { localTime, nextQuarterHour } from './clock.js';

export interface ContactRules {
  /** First local hour in which the business may start contact. */
  startHour: number;
  /** Contact must start before this local hour. */
  endHour: number;
  /** Most messages the business may start in one local day. */
  maxPerDay: number;
}

export interface ContactPreferences {
  timeZone: string;
  stopAutomatedMessages: boolean;
  /** No contact before this local date. */
  pausedUntil: string | null;
  preferredHours: { from: number; to: number } | null;
}

export type ContactDecision =
  | { action: 'send' }
  | { action: 'wait'; until: Date }
  | { action: 'skip'; reason: string };

/** The hours in which this customer may be contacted: the permitted hours, narrowed to their preference. */
export function contactHours(rules: ContactRules, preferences: ContactPreferences): { from: number; to: number } {
  return {
    from: Math.max(rules.startHour, preferences.preferredHours?.from ?? 0),
    to: Math.min(rules.endHour, preferences.preferredHours?.to ?? 24),
  };
}

/**
 * Decides whether a message the business starts may go out now. It runs just before sending,
 * because a customer can opt out, or the clock can pass the permitted hours, while a message waits.
 */
export function decideContact(input: {
  now: Date;
  rules: ContactRules;
  preferences: ContactPreferences;
  sentToday: number;
  /** The customer asked for this contact at this time, which the hours and the daily limit allow for. */
  requestedByCustomer: boolean;
}): ContactDecision {
  const { now, rules, preferences, sentToday, requestedByCustomer } = input;
  if (preferences.stopAutomatedMessages) return { action: 'skip', reason: 'customer_stopped_messages' };
  if (requestedByCustomer) return { action: 'send' };

  const today = localTime(now, preferences.timeZone);
  const hours = contactHours(rules, preferences);
  const allowed = (date: string, hour: number) =>
    hour >= hours.from &&
    hour < hours.to &&
    (preferences.pausedUntil === null || date >= preferences.pausedUntil) &&
    (sentToday < rules.maxPerDay || date !== today.date);

  if (allowed(today.date, today.hour)) return { action: 'send' };
  const until = nextQuarterHour(now, preferences.timeZone, (local) => allowed(local.date, local.hour));
  return until ? { action: 'wait', until } : { action: 'skip', reason: 'no_permitted_time_in_two_weeks' };
}
