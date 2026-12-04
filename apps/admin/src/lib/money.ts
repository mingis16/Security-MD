import { formatMoney, money } from "@guardops/shared";

/** Formats integer minor units (as the API sends them: a string) for display. Never uses floats. */
export function showMoney(
  minor: string | bigint | null | undefined,
  currency: string,
  locale: string,
): string {
  if (minor === null || minor === undefined || minor === "") return "—";
  try {
    return formatMoney(money(typeof minor === "bigint" ? minor : BigInt(minor), currency), locale);
  } catch {
    return "—";
  }
}
