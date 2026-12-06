/**
 * Payroll calculator (spec §11). Phase 2 adds the daily wage (§11.2) used by the live preview on the
 * staff Pay section; Phase 8 adds `calculatePay(inputs, rules) → result` (./calculate.ts).
 * ESLint and a test ban float maths in this folder: everything is bigint minor units.
 */
import type { DailyRateMethod } from "../enums";
import { divRoundHalfUp } from "../money";

export const PAYROLL_MODULE_PHASE = 8 as const;

export interface DailyWageInput {
  monthlySalaryMinor: bigint;
  method: DailyRateMethod;
  /** FIXED_DAYS divisor (tenant setting, default 30). */
  fixedDays: number;
  /** Calendar month the wage is for (month 1–12). */
  year: number;
  month: number;
  /** SCHEDULED_SHIFTS: the guard's work days scheduled that month (see countWorkDays). */
  scheduledWorkDays?: number;
}

export type DailyWage =
  | {
      ok: true;
      amountMinor: bigint;
      /** What the salary was divided by. */
      divisor: number;
      method: DailyRateMethod;
      /** SCHEDULED_SHIFTS until the month's roster is final (§11.2). */
      estimate: boolean;
    }
  | { ok: false; reason: "no_shifts_scheduled" };

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Daily wage = monthly salary ÷ divisor, rounded half-up to the currency's minor unit (§11.2).
 * Rounding rule: `divRoundHalfUp` — exactly half a minor unit goes up (SLE 3,000.00 ÷ 26 = 115.384…
 * → 115.38; 100.005 → 100.01).
 */
export function dailyWage(input: DailyWageInput): DailyWage {
  let divisor: number;
  switch (input.method) {
    case "FIXED_DAYS":
      divisor = input.fixedDays;
      break;
    case "CALENDAR_DAYS":
      divisor = daysInMonth(input.year, input.month);
      break;
    case "SCHEDULED_SHIFTS":
      divisor = input.scheduledWorkDays ?? 0;
      if (divisor <= 0) return { ok: false, reason: "no_shifts_scheduled" };
      break;
  }
  if (!Number.isInteger(divisor) || divisor <= 0) throw new RangeError("Bad daily-wage divisor");
  return {
    ok: true,
    amountMinor: divRoundHalfUp(input.monthlySalaryMinor, BigInt(divisor)),
    divisor,
    method: input.method,
    estimate: input.method === "SCHEDULED_SHIFTS",
  };
}

/**
 * Work days for a list of shift lengths (§11.2): each shift is one day, and a shift longer than
 * `longShiftDoubleDayHours` (when set) counts as two.
 */
export function countWorkDays(
  shiftMinutes: readonly number[],
  longShiftDoubleDayHours: number | null,
): number {
  const limit = longShiftDoubleDayHours === null ? null : longShiftDoubleDayHours * 60;
  return shiftMinutes.reduce((n, m) => n + (limit !== null && m > limit ? 2 : 1), 0);
}

export * from "./calculate";
