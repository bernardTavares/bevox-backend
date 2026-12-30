/**
 * An instant as a business's clock shows it: the day and the time in the
 * business's time zone.
 *
 * A screen shows every `*_day` and `*_time` as it comes and converts nothing,
 * so the conversion is the server's, here, for every answer that carries an
 * instant beside its day and time.
 *
 * Pure: no database, no clock of its own. A time zone the runtime does not
 * know throws a `RangeError`; the zone always comes from the business's own
 * row, which was checked when it was written.
 */

const formatters = new Map<string, Intl.DateTimeFormat>();

/** One formatter a time zone: making one costs far more than using it. */
function formatterOf(timezone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    formatters.set(timezone, formatter);
  }
  return formatter;
}

export interface LocalDayTime {
  /** `YYYY-MM-DD`. */
  day: string;
  /** `HH:MM`, from 00:00 to 23:59. */
  time: string;
}

/** The day and the time of an instant in a time zone (an IANA name). */
export function localDayTime(instant: Date, timezone: string): LocalDayTime {
  const parts: Record<string, string> = {};
  for (const part of formatterOf(timezone).formatToParts(instant)) parts[part.type] = part.value;
  return {
    day: `${parts["year"]}-${parts["month"]}-${parts["day"]}`,
    time: `${parts["hour"]}:${parts["minute"]}`,
  };
}

/** The same, for an instant that may be none: both null with it. */
export function localDayTimeOrNull(
  instant: Date | null,
  timezone: string,
): { day: string | null; time: string | null } {
  return instant === null ? { day: null, time: null } : localDayTime(instant, timezone);
}
