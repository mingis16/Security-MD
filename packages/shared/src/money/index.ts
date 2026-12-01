/**
 * Money helpers. Spec §4 / §17: integer minor units (bigint) + ISO 4217 currency, never floating point.
 * Full payroll maths arrives in Phase 8; these primitives are what every later calculation builds on.
 */

export interface Money {
  /** Amount in the currency's minor unit (e.g. cents). */
  readonly amountMinor: bigint;
  /** ISO 4217 code, e.g. "SLE", "NGN", "GHS", "USD". */
  readonly currency: string;
}

/** Number of minor-unit digits for a currency, per Intl (SLE → 2, JPY → 0). */
export function currencyExponent(currency: string): number {
  const opts = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions();
  return opts.maximumFractionDigits ?? 2;
}

export function money(amountMinor: bigint, currency: string): Money {
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error(`Invalid currency code: ${currency}`);
  return { amountMinor, currency };
}

/**
 * Integer division rounding half away from zero ("round half-up" for positive amounts).
 * Documented rounding rule for all pay calculations (§11.2).
 */
export function divRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) throw new RangeError("Division by zero");
  const negative = numerator < 0n !== denominator < 0n;
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  const q = n / d;
  const r = n % d;
  const rounded = r * 2n >= d ? q + 1n : q;
  return negative ? -rounded : rounded;
}

/**
 * Parses a user-typed major-unit string ("3,000", "3000.5", "1 250.75") into minor units without floats.
 * Returns null if the text is not a valid amount for the currency.
 */
export function parseMoney(input: string, currency: string): bigint | null {
  const exp = currencyExponent(currency);
  const cleaned = input.replace(/[\s,]/g, "");
  const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(cleaned);
  if (!m) return null;
  const [, sign, whole = "0", frac = ""] = m;
  if (frac.length > exp) return null;
  const minor = BigInt(whole + frac.padEnd(exp, "0"));
  return sign ? -minor : minor;
}

/** Formats minor units in the tenant's locale, e.g. formatMoney(money(10000n,"SLE"),"en-SL") → "SLE 100.00". */
export function formatMoney(value: Money, locale: string): string {
  const exp = currencyExponent(value.currency);
  const negative = value.amountMinor < 0n;
  const abs = negative ? -value.amountMinor : value.amountMinor;
  const divisor = 10n ** BigInt(exp);
  const whole = abs / divisor;
  const frac = (abs % divisor).toString().padStart(exp, "0");
  // Intl.NumberFormat accepts a decimal string (exact, no float conversion) in modern runtimes.
  const decimalString = `${negative ? "-" : ""}${whole.toString()}${exp > 0 ? `.${frac}` : ""}`;
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency: value.currency,
    currencyDisplay: "code",
    minimumFractionDigits: exp,
    maximumFractionDigits: exp,
  }).format(decimalString as unknown as number);
}
