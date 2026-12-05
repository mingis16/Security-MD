import { zonedToUtc } from "@guardops/shared";

const DAY = 86_400_000;

/** [start of the day, start of the next day] in the company's time zone, as ISO instants. */
export function dayRange(date: string, tz: string): { from: string; to: string } {
  const next = new Date(Date.parse(`${date}T00:00:00Z`) + DAY).toISOString().slice(0, 10);
  return {
    from: zonedToUtc(date, "00:00", tz).toISOString(),
    to: zonedToUtc(next, "00:00", tz).toISOString(),
  };
}
