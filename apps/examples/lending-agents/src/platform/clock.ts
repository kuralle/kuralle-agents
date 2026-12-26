export type Clock = () => Date;

const QUARTER_HOUR_MS = 15 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface LocalTime {
  /** ISO calendar date in the time zone, for example 2027-01-05. */
  date: string;
  weekday: string;
  hour: number;
  minute: number;
}

export function localTime(at: Date, timeZone: string): LocalTime {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'long',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(at)
      .map((part) => [part.type, part.value]),
  );
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: String(parts.weekday),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
  };
}

/** The first quarter hour, at or after `from`, that satisfies `matches`. Looks two weeks ahead. */
export function nextQuarterHour(
  from: Date,
  timeZone: string,
  matches: (local: LocalTime) => boolean,
): Date | undefined {
  const start = Math.ceil(from.getTime() / QUARTER_HOUR_MS) * QUARTER_HOUR_MS;
  for (let at = start; at < start + 14 * DAY_MS; at += QUARTER_HOUR_MS) {
    if (matches(localTime(new Date(at), timeZone))) return new Date(at);
  }
  return undefined;
}

/** The instant of a local wall-clock time, or undefined when it is past or more than two weeks away. */
export function instantOf(date: string, hour: number, minute: number, from: Date, timeZone: string): Date | undefined {
  const quarter = Math.floor(minute / 15) * 15;
  return nextQuarterHour(
    from,
    timeZone,
    (local) => local.date === date && local.hour === hour && local.minute === quarter,
  );
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/**
 * What the agent needs to turn "Friday" or "parso" into a date. Listing the days is more
 * reliable than asking a fast model to do calendar arithmetic.
 */
export function describeCalendar(now: Date, timeZone: string): string {
  const today = localTime(now, timeZone);
  const days = Array.from({ length: 15 }, (_, offset) => {
    const local = localTime(new Date(now.getTime() + offset * DAY_MS), timeZone);
    return `${local.weekday} ${local.date}`;
  });
  const clock = `${String(today.hour).padStart(2, '0')}:${String(today.minute).padStart(2, '0')}`;
  return `Customer's local time: ${clock} on ${days[0]} (today). Next days: ${days.slice(1).join(', ')}.`;
}
