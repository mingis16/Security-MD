/**
 * Calendar helpers for site-local planning (spec §17: UTC in storage and the API, shown in the site's
 * timezone). Uses only Intl — no timezone library — and handles daylight-saving gaps/overlaps.
 *
 * A "local date" is "YYYY-MM-DD"; a "local time" is "HH:MM" (24 h).
 */
import { z } from "zod";

export const LocalDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-31")
  .refine((s) => !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && toIsoDate(parseIsoDate(s)) === s, {
    message: "This date does not exist",
  });
export const LocalTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a time like 06:00");

/** "2026-12-04" → a UTC-midnight Date (calendar arithmetic only, never shown). */
export function parseIsoDate(date: string): Date {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d));
}

export function toIsoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function addDays(date: string, days: number): string {
  const d = parseIsoDate(date);
  d.setUTCDate(d.getUTCDate() + days);
  return toIsoDate(d);
}

/** Whole days from a to b (b − a). */
export function daysBetween(a: string, b: string): number {
  return Math.round((parseIsoDate(b).getTime() - parseIsoDate(a).getTime()) / 86_400_000);
}

/** 0 = Sunday … 6 = Saturday. */
export function weekday(date: string): number {
  return parseIsoDate(date).getUTCDay();
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    fmtCache.set(tz, f);
  }
  return f;
}

/** Wall-clock parts of an instant in a timezone. */
export function zonedParts(instant: Date, tz: string) {
  const parts = Object.fromEntries(
    formatter(tz)
      .formatToParts(instant)
      .filter((p) => p.type !== "literal")
      .map((p) => [p.type, p.value]),
  ) as Record<"year" | "month" | "day" | "hour" | "minute" | "second", string>;
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`,
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

/** Offset of `tz` from UTC at `instant`, in minutes (Lagos → +60). */
export function tzOffsetMinutes(instant: Date, tz: string): number {
  const p = zonedParts(instant, tz);
  const asUtc = Date.UTC(
    Number(p.date.slice(0, 4)),
    Number(p.date.slice(5, 7)) - 1,
    Number(p.date.slice(8, 10)),
    p.hour,
    p.minute,
    p.second,
  );
  return Math.round((asUtc - Math.floor(instant.getTime() / 1000) * 1000) / 60_000);
}

/**
 * The UTC instant of a wall-clock time in a timezone. In a DST gap (the clock jumps forward) the time is
 * moved forward by the gap; in an overlap (the clock goes back) the earlier instant is used.
 */
export function zonedToUtc(date: string, time: string, tz: string): Date {
  const [h, m] = time.split(":").map(Number) as [number, number];
  const d = parseIsoDate(date);
  const wall = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h, m);
  // The offsets a day either side cover every real-world change (they are months apart).
  const before = tzOffsetMinutes(new Date(wall - 86_400_000), tz);
  const after = tzOffsetMinutes(new Date(wall + 86_400_000), tz);
  const candidates = [...new Set([wall - before * 60_000, wall - after * 60_000])].sort(
    (a, b) => a - b,
  );
  for (const c of candidates) {
    const back = zonedParts(new Date(c), tz);
    if (back.date === date && back.time === time) return new Date(c); // earliest real match
  }
  // In a gap: use the offset from before the jump, i.e. move the time forward by the gap.
  return new Date(wall - before * 60_000);
}

/** The local calendar date of an instant in a timezone. */
export function localDateOf(instant: Date, tz: string): string {
  return zonedParts(instant, tz).date;
}

/** Monday of the week containing `date` (weeks start on Monday in the schedule grid). */
export function startOfWeek(date: string): string {
  const wd = weekday(date);
  return addDays(date, wd === 0 ? -6 : 1 - wd);
}
