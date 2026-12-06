/**
 * `calculatePay(inputs, rules) → result` (spec §11.3–§11.4): one guard, one month. Pure and
 * deterministic — the server runs it as the source of truth (running totals, period close) and the
 * admin UI uses it for previews. Everything is bigint minor units; ESLint and a test ban float maths.
 *
 * Rounding (DECISIONS D-087): every line is rounded half-up to the currency's minor unit on its own
 * (`divRoundHalfUp`); totals are exact sums of the rounded lines.
 */
import type { z } from "zod";
import type { PayRules } from "../tenant-settings";
import { divRoundHalfUp } from "../money";
import { countWorkDays, dailyWage } from "./index";

export type PayRulesInput = z.infer<typeof PayRules>;

/** What a booked shift came to, once it is final (`pending` = not final yet; ignored, shown as an estimate). */
export type PayShiftStatus = "worked" | "absent" | "leave_paid" | "leave_unpaid" | "pending";

/** Automatic deductions a manager can waive (with a reason, kept as a correction — §11.3). */
export const WAIVABLE_RULES = ["absent", "late", "left_early", "missed_patrols"] as const;
export type WaivableRule = (typeof WAIVABLE_RULES)[number];

export interface PayShift {
  assignmentId: string;
  /** Local date (company time zone) the shift starts, YYYY-MM-DD. */
  date: string;
  /** Planned length in minutes. */
  minutes: number;
  status: PayShiftStatus;
  /** An extra shift (second shift / cover), paid on top of the salary. */
  extra: boolean;
  lateMinutes: number;
  earlyLeaveMinutes: number;
  missedPatrols: number;
  /** Rule → reason, for deductions a manager waived on this shift. */
  waived?: Partial<Record<WaivableRule, string>>;
}

export interface PaySalary {
  /** YYYY-MM-DD the salary starts from. */
  effectiveFrom: string;
  monthlySalaryMinor: bigint;
  /** Recurring monthly allowances (transport, food, risk…). */
  allowances: { kind: string; label?: string | null; amountMinor: bigint }[];
}

export const ADJUSTMENT_KINDS = [
  "advance",
  "loan",
  "uniform",
  "other_deduction",
  "bonus",
  "allowance",
  "correction",
] as const;
export type AdjustmentKind = (typeof ADJUSTMENT_KINDS)[number];

export interface PayAdjustmentInput {
  id: string;
  kind: AdjustmentKind;
  direction: "add" | "deduct";
  totalMinor: bigint;
  /** Repaid / paid over this many months (1 = all this month). */
  instalments: number;
  /** First month, YYYY-MM. */
  startPeriod: string;
  description: string;
}

export interface PayInputs {
  period: { year: number; month: number };
  currency: string;
  salaries: PaySalary[];
  /** Employment dates (YYYY-MM-DD), for joining / leaving mid-month. */
  employment: { start: string | null; end: string | null };
  shifts: PayShift[];
  /** Public holidays (YYYY-MM-DD). */
  holidays: string[];
  adjustments: PayAdjustmentInput[];
}

export const PAY_LINE_CODES = [
  "SALARY",
  "ALLOWANCE",
  "ABSENT",
  "LEAVE_UNPAID",
  "LATE",
  "LEFT_EARLY",
  "MISSED_PATROL",
  "EXTRA_SHIFT",
  "HOLIDAY",
  "ADJUSTMENT_ADD",
  "ADJUSTMENT_DEDUCT",
  "CAP",
] as const;
export type PayLineCode = (typeof PAY_LINE_CODES)[number];

export interface PayLine {
  code: PayLineCode;
  /** Signed: money added is positive, money taken off is negative. */
  amountMinor: bigint;
  date: string | null;
  assignmentId: string | null;
  adjustmentId: string | null;
  /** Days, minutes, patrols… depending on the code. */
  quantity: number;
  /** The numbers behind the line, for the payslip and the calendar ("why"). */
  detail: Record<string, string | number>;
  /** Waived deductions keep their line at 0, with the reason and the original amount. */
  waived: { reason: string; originalMinor: bigint } | null;
}

export interface DailyWageSnapshot {
  from: string;
  to: string;
  monthlySalaryMinor: bigint;
  dailyWageMinor: bigint;
  divisor: number;
  method: PayRulesInput["dailyRateMethod"];
}

export interface PaySummary {
  daysWorked: number;
  absentDays: number;
  leaveDays: number;
  lateMinutes: number;
  earlyLeaveMinutes: number;
  missedPatrols: number;
  extraShifts: number;
  /** Shifts not final yet (the month is then an estimate). */
  pendingShifts: number;
}

export type PayResult =
  | {
      ok: true;
      currency: string;
      lines: PayLine[];
      /** Prorated salary (SALARY lines). */
      baseMinor: bigint;
      /** Allowances, extra shifts, holidays, bonuses (positive). */
      addedMinor: bigint;
      /** Everything taken off after the cap (positive). */
      takenOffMinor: bigint;
      grossMinor: bigint;
      netMinor: bigint;
      capped: boolean;
      /** Deductions above the warning level (§11.3, default 30 %). */
      warn: boolean;
      summary: PaySummary;
      dailyWages: DailyWageSnapshot[];
      estimate: boolean;
    }
  | { ok: false; reason: "no_salary" };

// ── dates (YYYY-MM-DD strings, UTC maths, whole days only) ──────────────────────────────────────
const DAY_MS = 86_400_000;
const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;
const dayNo = (s: string) => {
  const [y, m, d] = s.split("-").map(Number) as [number, number, number];
  return Date.UTC(y, m - 1, d) / DAY_MS;
};
const fromDayNo = (n: number) => new Date(n * DAY_MS).toISOString().slice(0, 10);
export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}
export function periodKey(year: number, month: number): string {
  return `${year}-${pad(month)}`;
}
function monthsBetween(fromKey: string, year: number, month: number): number {
  const [fy, fm] = fromKey.split("-").map(Number) as [number, number];
  return (year - fy) * 12 + (month - fm);
}

/** This month's instalment of an adjustment: equal parts, the rounding remainder on the last one. */
export function instalmentFor(adj: PayAdjustmentInput, year: number, month: number): bigint {
  const n = Math.max(1, adj.instalments);
  const i = monthsBetween(adj.startPeriod, year, month);
  if (i < 0 || i >= n) return 0n;
  const part = adj.totalMinor / BigInt(n);
  return i === n - 1 ? adj.totalMinor - part * BigInt(n - 1) : part;
}

const mul = (a: bigint, num: number, den: number) => divRoundHalfUp(a * BigInt(num), BigInt(den));

/** The late / left-early deduction for one shift (§11.3). `shiftValue` = daily wage × work days. */
export function lateDeduction(
  shiftValue: bigint,
  shiftMinutes: number,
  minutesLate: number,
  rule: PayRulesInput["late"],
): bigint {
  if (rule.mode === "none" || minutesLate <= rule.graceMinutes || shiftMinutes <= 0) return 0n;
  if (rule.mode === "per_minute") {
    // Minutes beyond the grace time, at daily wage ÷ shift minutes each; never more than the shift.
    const charged = Math.min(minutesLate - rule.graceMinutes, shiftMinutes);
    return mul(shiftValue, charged, shiftMinutes);
  }
  const tier = [...rule.tiers]
    .sort((a, b) => a.fromMinutes - b.fromMinutes)
    .filter((t) => t.fromMinutes <= minutesLate)
    .at(-1);
  return tier ? mul(shiftValue, tier.percent, 100) : 0n;
}

export function calculatePay(inputs: PayInputs, rules: PayRulesInput): PayResult {
  const { year, month } = inputs.period;
  const dim = daysInMonth(year, month);
  const monthStart = dayNo(ymd(year, month, 1));
  const monthEnd = monthStart + dim - 1;
  const from = Math.max(
    monthStart,
    inputs.employment.start ? dayNo(inputs.employment.start) : monthStart,
  );
  const to = Math.min(monthEnd, inputs.employment.end ? dayNo(inputs.employment.end) : monthEnd);

  const salaries = [...inputs.salaries].sort((a, b) =>
    a.effectiveFrom.localeCompare(b.effectiveFrom),
  );
  if (!salaries.length) return { ok: false, reason: "no_salary" };
  const salaryOn = (day: number): PaySalary | null =>
    salaries.filter((s) => dayNo(s.effectiveFrom) <= day).at(-1) ?? null;

  const inWindow = inputs.shifts.filter((s) => {
    const d = dayNo(s.date);
    return d >= from && d <= to && d >= monthStart && d <= monthEnd;
  });
  const workDays = (s: PayShift) => countWorkDays([s.minutes], rules.longShiftDoubleDayHours);
  const scheduledWorkDays = countWorkDays(
    inWindow.filter((s) => !s.extra).map((s) => s.minutes),
    rules.longShiftDoubleDayHours,
  );

  // Daily wage per salary (§11.2), snapshotted onto the result. SCHEDULED_SHIFTS with no booked
  // shifts this month (e.g. only extra shifts) falls back to the fixed-days divisor (D-087).
  const wageInput = (s: PaySalary) => {
    const fallback = rules.dailyRateMethod === "SCHEDULED_SHIFTS" && scheduledWorkDays === 0;
    return dailyWage({
      monthlySalaryMinor: s.monthlySalaryMinor,
      method: fallback ? "FIXED_DAYS" : rules.dailyRateMethod,
      fixedDays: rules.fixedDays,
      year,
      month,
      scheduledWorkDays,
    });
  };
  const wageCache = new Map<PaySalary, bigint>();
  const wageOf = (s: PaySalary): bigint => {
    const hit = wageCache.get(s);
    if (hit !== undefined) return hit;
    const w = wageInput(s);
    const v = w.ok ? w.amountMinor : 0n;
    wageCache.set(s, v);
    return v;
  };
  const dwOn = (date: string) => {
    const s = salaryOn(dayNo(date));
    return s ? wageOf(s) : 0n;
  };

  const lines: PayLine[] = [];
  const line = (l: Partial<PayLine> & Pick<PayLine, "code" | "amountMinor">): void => {
    lines.push({
      date: null,
      assignmentId: null,
      adjustmentId: null,
      quantity: 1,
      detail: {},
      waived: null,
      ...l,
    });
  };

  // 1. Salary and allowances, pro-rated by calendar days employed at each salary (D-087).
  const dailyWages: DailyWageSnapshot[] = [];
  if (from <= to) {
    let segStart = from;
    for (let day = from; day <= to + 1; day++) {
      const changes = day > to || salaryOn(day) !== salaryOn(segStart);
      if (!changes) continue;
      const s = salaryOn(segStart);
      const days = day - segStart;
      if (s && days > 0) {
        const full = days === dim;
        const amount = full ? s.monthlySalaryMinor : mul(s.monthlySalaryMinor, days, dim);
        const segFrom = fromDayNo(segStart);
        const segTo = fromDayNo(day - 1);
        line({
          code: "SALARY",
          amountMinor: amount,
          date: segFrom,
          quantity: days,
          detail: {
            monthlySalaryMinor: s.monthlySalaryMinor.toString(),
            days,
            daysInMonth: dim,
            to: segTo,
          },
        });
        for (const a of s.allowances) {
          if (a.amountMinor <= 0n) continue;
          line({
            code: "ALLOWANCE",
            amountMinor: full ? a.amountMinor : mul(a.amountMinor, days, dim),
            date: segFrom,
            quantity: days,
            detail: {
              kind: a.kind,
              label: a.label ?? a.kind,
              monthlyMinor: a.amountMinor.toString(),
            },
          });
        }
        const w = wageInput(s);
        dailyWages.push({
          from: segFrom,
          to: segTo,
          monthlySalaryMinor: s.monthlySalaryMinor,
          dailyWageMinor: w.ok ? w.amountMinor : 0n,
          divisor: w.ok ? w.divisor : 0,
          method: w.ok ? w.method : rules.dailyRateMethod,
        });
      }
      segStart = day;
    }
  }

  // 2. Shift by shift (date order, so "free" missed patrols go to the first ones).
  const summary: PaySummary = {
    daysWorked: 0,
    absentDays: 0,
    leaveDays: 0,
    lateMinutes: 0,
    earlyLeaveMinutes: 0,
    missedPatrols: 0,
    extraShifts: 0,
    pendingShifts: 0,
  };
  const holidays = new Set(inputs.holidays);
  let freePatrolsLeft = rules.missedPatrols.freePerMonth;
  const sorted = [...inWindow].sort(
    (a, b) => a.date.localeCompare(b.date) || a.assignmentId.localeCompare(b.assignmentId),
  );
  const deduct = (
    code: PayLineCode,
    s: PayShift,
    amount: bigint,
    rule: WaivableRule | null,
    quantity: number,
    detail: Record<string, string | number>,
  ) => {
    if (amount <= 0n) return;
    const reason = rule ? s.waived?.[rule] : undefined;
    line({
      code,
      amountMinor: reason ? 0n : -amount,
      date: s.date,
      assignmentId: s.assignmentId,
      quantity,
      detail,
      waived: reason ? { reason, originalMinor: -amount } : null,
    });
  };

  for (const s of sorted) {
    const dw = dwOn(s.date);
    const wd = workDays(s);
    const value = dw * BigInt(wd);
    const base = { dailyWageMinor: dw.toString(), workDays: wd };
    switch (s.status) {
      case "pending":
        summary.pendingShifts++;
        continue;
      case "leave_paid":
        summary.leaveDays += wd;
        continue;
      case "leave_unpaid":
        summary.leaveDays += wd;
        deduct("LEAVE_UNPAID", s, value, null, wd, base);
        continue;
      case "absent":
        if (s.extra) continue; // an extra shift not worked: no pay, nothing taken off
        summary.absentDays += wd;
        deduct(
          "ABSENT",
          s,
          value * BigInt(rules.absence.dailyWages) + BigInt(rules.absence.extraPenaltyMinor),
          "absent",
          wd,
          {
            ...base,
            dailyWages: rules.absence.dailyWages,
            penaltyMinor: rules.absence.extraPenaltyMinor,
          },
        );
        continue;
      case "worked":
        break;
    }
    // Worked.
    if (s.extra) {
      summary.extraShifts++;
      line({
        code: "EXTRA_SHIFT",
        amountMinor: mul(value, rules.overtimeMultiplierBp, 10000),
        date: s.date,
        assignmentId: s.assignmentId,
        quantity: wd,
        detail: { ...base, multiplierBp: rules.overtimeMultiplierBp },
      });
    } else {
      summary.daysWorked += wd;
    }
    if (holidays.has(s.date) && rules.holidayMultiplierBp > 10000) {
      line({
        code: "HOLIDAY",
        amountMinor: mul(value, rules.holidayMultiplierBp - 10000, 10000),
        date: s.date,
        assignmentId: s.assignmentId,
        quantity: wd,
        detail: { ...base, multiplierBp: rules.holidayMultiplierBp },
      });
    }
    if (s.lateMinutes > 0) summary.lateMinutes += s.lateMinutes;
    deduct(
      "LATE",
      s,
      lateDeduction(value, s.minutes, s.lateMinutes, rules.late),
      "late",
      s.lateMinutes,
      {
        ...base,
        shiftMinutes: s.minutes,
        graceMinutes: rules.late.graceMinutes,
        mode: rules.late.mode,
      },
    );
    if (s.earlyLeaveMinutes > 0) summary.earlyLeaveMinutes += s.earlyLeaveMinutes;
    if (rules.leftEarlySameAsLate)
      deduct(
        "LEFT_EARLY",
        s,
        lateDeduction(value, s.minutes, s.earlyLeaveMinutes, rules.late),
        "left_early",
        s.earlyLeaveMinutes,
        {
          ...base,
          shiftMinutes: s.minutes,
          graceMinutes: rules.late.graceMinutes,
          mode: rules.late.mode,
        },
      );
    if (s.missedPatrols > 0) {
      summary.missedPatrols += s.missedPatrols;
      const free = Math.min(freePatrolsLeft, s.missedPatrols);
      freePatrolsLeft -= free;
      const charged = s.missedPatrols - free;
      const mp = rules.missedPatrols;
      if (charged > 0 && mp.mode !== "off") {
        const each =
          mp.mode === "fixed" ? BigInt(mp.amountMinor) : mul(dw, mp.percentOfDailyWage, 100);
        deduct("MISSED_PATROL", s, each * BigInt(charged), "missed_patrols", charged, {
          ...base,
          missed: s.missedPatrols,
          free,
          mode: mp.mode,
          eachMinor: each.toString(),
        });
      }
    }
  }

  // 3. Manual adjustments for this month (instalments).
  for (const a of inputs.adjustments) {
    const amount = instalmentFor(a, year, month);
    if (amount <= 0n) continue;
    const i = monthsBetween(a.startPeriod, year, month);
    line({
      code: a.direction === "add" ? "ADJUSTMENT_ADD" : "ADJUSTMENT_DEDUCT",
      amountMinor: a.direction === "add" ? amount : -amount,
      adjustmentId: a.id,
      quantity: 1,
      detail: {
        kind: a.kind,
        description: a.description,
        instalment: i + 1,
        instalments: Math.max(1, a.instalments),
        totalMinor: a.totalMinor.toString(),
      },
    });
  }

  // 4. Totals and the deduction cap (§11.3).
  let baseMinor = 0n;
  let addedMinor = 0n;
  let takenOff = 0n;
  for (const l of lines) {
    if (l.code === "SALARY") baseMinor += l.amountMinor;
    else if (l.amountMinor > 0n) addedMinor += l.amountMinor;
    else takenOff -= l.amountMinor;
  }
  const grossMinor = baseMinor + addedMinor;
  const maxOff =
    grossMinor > 0n ? divRoundHalfUp(grossMinor * BigInt(rules.maxDeductionPercent), 100n) : 0n;
  let capped = false;
  if (takenOff > maxOff) {
    capped = true;
    line({
      code: "CAP",
      amountMinor: takenOff - maxOff,
      quantity: rules.maxDeductionPercent,
      detail: { maxDeductionPercent: rules.maxDeductionPercent, beforeMinor: takenOff.toString() },
    });
    takenOff = maxOff;
  }
  const warn =
    grossMinor > 0n && takenOff * 100n > grossMinor * BigInt(rules.deductionWarningPercent);

  return {
    ok: true,
    currency: inputs.currency,
    lines,
    baseMinor,
    addedMinor,
    takenOffMinor: takenOff,
    grossMinor,
    netMinor: grossMinor - takenOff,
    capped,
    warn,
    summary,
    dailyWages,
    estimate: summary.pendingShifts > 0,
  };
}
