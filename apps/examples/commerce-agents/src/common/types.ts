// Data types both roles share. Role-specific types live in the role packages.

export const PROVENANCE_CAP = 200;

/** Insert-or-refresh a provenance record; the map keeps its newest PROVENANCE_CAP entries. */
export function remember<T>(records: Record<string, T>, key: string, value: T): void {
  delete records[key];
  records[key] = value;
  const keys = Object.keys(records);
  for (let i = 0; keys.length - i > PROVENANCE_CAP; i += 1) {
    delete records[keys[i]!];
  }
}

export type MemoryCategory = 'preference' | 'constraint' | 'context';
export const MEMORY_CATEGORIES: readonly MemoryCategory[] = ['preference', 'constraint', 'context'];

export interface MemoryFact {
  key: string;
  value: string;
  category: MemoryCategory;
  /** ISO timestamp. */
  updated_at?: string;
  /** The writing session's `sessionTag`, not its id. */
  source_session_id?: string;
}

/** The host-supplied clock a session context carries. */
export interface ClockContext {
  timezone?: string;
  now?: Date;
}

export function localNow(clock: ClockContext): Date | undefined {
  if (clock.now) return clock.now;
  if (clock.timezone) return new Date();
  return undefined;
}

/** The session clock as the context block carries it: the current hour, so a new minute moves nothing. */
export function contextClock(now: Date, timezone?: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false,
    weekday: 'short',
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const hour = get('hour') === '24' ? '00' : get('hour');
  return `${get('year')}-${get('month')}-${get('day')}T${hour}:00 (${get('weekday')})`;
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function parseIsoDate(text: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const date = new Date(`${text}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 86_400_000);
}

export function daysBetween(from: Date, to: Date): number {
  return Math.floor((to.getTime() - from.getTime()) / 86_400_000);
}

export function utcToday(): Date {
  return new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
}
