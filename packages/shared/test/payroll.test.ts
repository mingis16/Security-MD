/**
 * Phase 8 "done when": table-driven payroll tests with exact expected totals (spec §11.4).
 * Money is minor units (SLE: 2 decimals). Salary SLE 3,000.00 = 300000; default daily wage ÷ 30 = 10000.
 */
import { describe, expect, it } from "vitest";
import { PayRules } from "../src/tenant-settings";
import {
  calculatePay,
  instalmentFor,
  lateDeduction,
  type PayInputs,
  type PayResult,
  type PayRulesInput,
  type PayShift,
} from "../src/payroll";

const RULES = PayRules.parse({});
const rules = (over: Record<string, unknown> = {}): PayRulesInput => PayRules.parse(over);

let n = 0;
const shift = (date: string, over: Partial<PayShift> = {}): PayShift => ({
  assignmentId: `a${String(++n).padStart(3, "0")}`,
  date,
  minutes: 720,
  status: "worked",
  extra: false,
  lateMinutes: 0,
  earlyLeaveMinutes: 0,
  missedPatrols: 0,
  ...over,
});
/** Day-of-month numbers → worked 12-hour shifts in the given month. */
const days = (ym: string, list: number[], over: Partial<PayShift> = {}) =>
  list.map((d) => shift(`${ym}-${String(d).padStart(2, "0")}`, over));
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

const inputs = (over: Partial<PayInputs> = {}): PayInputs => ({
  period: { year: 2026, month: 11 },
  currency: "SLE",
  salaries: [{ effectiveFrom: "2026-01-01", monthlySalaryMinor: 300000n, allowances: [] }],
  employment: { start: null, end: null },
  shifts: days("2026-11", range(1, 20)),
  holidays: [],
  adjustments: [],
  ...over,
});

function ok(r: PayResult) {
  if (!r.ok) throw new Error(`not ok: ${r.reason}`);
  return r;
}
const net = (i: PayInputs, r: PayRulesInput = RULES) => ok(calculatePay(i, r)).netMinor;

describe("calculatePay — exact totals (spec §11.4)", () => {
  type Row = { name: string; i: PayInputs; r?: PayRulesInput; net: bigint };
  const table: Row[] = [
    { name: "full month, all worked", i: inputs(), net: 300000n },
    {
      name: "2 absent days → 2 daily wages off",
      i: inputs({
        shifts: [
          ...days("2026-11", range(1, 18)),
          ...days("2026-11", [19, 20], { status: "absent" }),
        ],
      }),
      net: 280000n,
    },
    {
      name: "absent with an extra fixed penalty",
      i: inputs({ shifts: days("2026-11", [3], { status: "absent" }) }),
      r: rules({ absence: { dailyWages: 1, extraPenaltyMinor: "2500" } }),
      net: 287500n,
    },
    {
      name: "20 min late, 5 min free, per minute: 10000 × 15 / 720 = 208.33 → 208",
      i: inputs({ shifts: days("2026-11", [2], { lateMinutes: 20 }) }),
      net: 299792n,
    },
    {
      name: "left 30 min early, same rule: 10000 × 25 / 720 = 347.2 → 347",
      i: inputs({ shifts: days("2026-11", [2], { earlyLeaveMinutes: 30 }) }),
      net: 299653n,
    },
    {
      name: "left early not charged when the setting is off",
      i: inputs({ shifts: days("2026-11", [2], { earlyLeaveMinutes: 30 }) }),
      r: rules({ leftEarlySameAsLate: false }),
      net: 300000n,
    },
    {
      name: "late within the grace time costs nothing",
      i: inputs({ shifts: days("2026-11", [2], { lateMinutes: 5 }) }),
      net: 300000n,
    },
    {
      name: "28-day month, calendar days: 300000 / 28 = 10714.29 → 10714; 1 absent",
      i: inputs({
        period: { year: 2026, month: 2 },
        shifts: days("2026-02", [10], { status: "absent" }),
      }),
      r: rules({ dailyRateMethod: "CALENDAR_DAYS" }),
      net: 289286n,
    },
    {
      name: "31-day month, calendar days: 300000 / 31 = 9677.42 → 9677; 1 absent",
      i: inputs({
        period: { year: 2026, month: 1 },
        shifts: days("2026-01", [10], { status: "absent" }),
      }),
      r: rules({ dailyRateMethod: "CALENDAR_DAYS" }),
      net: 290323n,
    },
    {
      name: "31-day month, fixed 30 days: the daily wage stays 10000",
      i: inputs({
        period: { year: 2026, month: 12 },
        shifts: days("2026-12", [31], { status: "absent" }),
      }),
      net: 290000n,
    },
    {
      name: "fixed 26 days: 300000 / 26 = 11538.46 → 11538; 1 absent",
      i: inputs({ shifts: days("2026-11", [4], { status: "absent" }) }),
      r: rules({ fixedDays: 26 }),
      net: 288462n,
    },
    {
      name: "scheduled shifts: 15 booked → 20000 a day; 1 absent",
      i: inputs({
        shifts: [...days("2026-11", range(1, 14)), ...days("2026-11", [15], { status: "absent" })],
      }),
      r: rules({ dailyRateMethod: "SCHEDULED_SHIFTS" }),
      net: 280000n,
    },
    {
      name: "24-hour shifts count as 2 days: 10 shifts = 20 days → 15000; 1 absent = 2 days",
      i: inputs({
        shifts: [
          ...days("2026-11", range(1, 9), { minutes: 1440 }),
          ...days("2026-11", [10], { minutes: 1440, status: "absent" }),
        ],
      }),
      r: rules({ dailyRateMethod: "SCHEDULED_SHIFTS", longShiftDoubleDayHours: 13 }),
      net: 270000n,
    },
    {
      name: "joined on the 16th of a 30-day month: 15 days = 150000; 1 absent",
      i: inputs({
        employment: { start: "2026-11-16", end: null },
        shifts: [...days("2026-11", [10]), ...days("2026-11", [20], { status: "absent" })],
      }),
      net: 140000n,
    },
    {
      name: "left after the 10th: 10 days = 100000 (later shifts ignored)",
      i: inputs({
        employment: { start: "2025-01-01", end: "2026-11-10" },
        shifts: days("2026-11", [25], { status: "absent" }),
      }),
      net: 100000n,
    },
    {
      name: "salary raised on the 21st: 200000 + 120000; absent on the 25th at the new wage 12000",
      i: inputs({
        salaries: [
          { effectiveFrom: "2026-01-01", monthlySalaryMinor: 300000n, allowances: [] },
          { effectiveFrom: "2026-11-21", monthlySalaryMinor: 360000n, allowances: [] },
        ],
        shifts: days("2026-11", [25], { status: "absent" }),
      }),
      net: 308000n,
    },
    {
      name: "extra shift worked at 1.5× → +15000; an extra shift not worked costs nothing",
      i: inputs({
        shifts: [
          ...days("2026-11", [5], { extra: true }),
          ...days("2026-11", [6], { extra: true, status: "absent" }),
        ],
      }),
      r: rules({ overtimeMultiplierBp: 15000 }),
      net: 315000n,
    },
    {
      name: "public holiday worked at 2× → +10000 extra",
      i: inputs({ shifts: days("2026-11", [27]), holidays: ["2026-11-27"] }),
      r: rules({ holidayMultiplierBp: 20000 }),
      net: 310000n,
    },
    {
      name: "holiday at the default 1.0× adds nothing",
      i: inputs({ shifts: days("2026-11", [27]), holidays: ["2026-11-27"] }),
      net: 300000n,
    },
    {
      name: "paid leave costs nothing; unpaid leave 1 day off",
      i: inputs({
        shifts: [
          ...days("2026-11", [3, 4], { status: "leave_paid" }),
          ...days("2026-11", [5], { status: "leave_unpaid" }),
        ],
      }),
      net: 290000n,
    },
    {
      name: "cap at 50 %: 20 absent days (200000) capped at 150000",
      i: inputs({ shifts: days("2026-11", range(1, 20), { status: "absent" }) }),
      r: rules({ maxDeductionPercent: 50 }),
      net: 150000n,
    },
    {
      name: "default cap 100 %: never below zero",
      i: inputs({
        period: { year: 2026, month: 12 },
        shifts: days("2026-12", range(1, 31), { status: "absent" }),
      }),
      net: 0n,
    },
    {
      name: "rounding half up: 300015 / 30 = 10000.5 → 10001",
      i: inputs({
        salaries: [{ effectiveFrom: "2026-01-01", monthlySalaryMinor: 300015n, allowances: [] }],
        shifts: days("2026-11", [9], { status: "absent" }),
      }),
      net: 290014n,
    },
    {
      name: "missed patrols, 500 each after 2 free a month (1 + 2 + 1 missed → 2 charged)",
      i: inputs({
        shifts: [
          ...days("2026-11", [1], { missedPatrols: 1 }),
          ...days("2026-11", [2], { missedPatrols: 2 }),
          ...days("2026-11", [3], { missedPatrols: 1 }),
        ],
      }),
      r: rules({
        missedPatrols: {
          mode: "fixed",
          amountMinor: "500",
          percentOfDailyWage: 0,
          freePerMonth: 2,
        },
      }),
      net: 299000n,
    },
    {
      name: "missed patrols, 10 % of the daily wage each, none free",
      i: inputs({ shifts: days("2026-11", [1], { missedPatrols: 3 }) }),
      r: rules({
        missedPatrols: {
          mode: "percent",
          amountMinor: "0",
          percentOfDailyWage: 10,
          freePerMonth: 0,
        },
      }),
      net: 297000n,
    },
    {
      name: "missed patrols cost nothing by default (off)",
      i: inputs({ shifts: days("2026-11", [1], { missedPatrols: 3 }) }),
      net: 300000n,
    },
    {
      name: "loan 100000 over 3 months from October: November pays 33333; bonus +5000",
      i: inputs({
        adjustments: [
          {
            id: "l1",
            kind: "loan",
            direction: "deduct",
            totalMinor: 100000n,
            instalments: 3,
            startPeriod: "2026-10",
            description: "Loan",
          },
          {
            id: "b1",
            kind: "bonus",
            direction: "add",
            totalMinor: 5000n,
            instalments: 1,
            startPeriod: "2026-11",
            description: "Good work",
          },
          {
            id: "o1",
            kind: "uniform",
            direction: "deduct",
            totalMinor: 7000n,
            instalments: 1,
            startPeriod: "2026-12",
            description: "Next month",
          },
        ],
      }),
      net: 271667n,
    },
    {
      name: "a waived absence costs nothing",
      i: inputs({
        shifts: days("2026-11", [8], { status: "absent", waived: { absent: "Hospital note" } }),
      }),
      net: 300000n,
    },
    {
      name: "allowance 20000 a month, joined on the 16th → 10000; salary 150000",
      i: inputs({
        employment: { start: "2026-11-16", end: null },
        salaries: [
          {
            effectiveFrom: "2026-01-01",
            monthlySalaryMinor: 300000n,
            allowances: [{ kind: "transport", amountMinor: 20000n }],
          },
        ],
        shifts: [],
      }),
      net: 160000n,
    },
  ];

  for (const row of table) {
    it(row.name, () => expect(net(row.i, row.r)).toBe(row.net));
  }
});

describe("calculatePay — lines, summary and flags", () => {
  it("summary counts days, minutes and patrols; pending shifts make it an estimate", () => {
    const r = ok(
      calculatePay(
        inputs({
          shifts: [
            ...days("2026-11", [1, 2], { lateMinutes: 12 }),
            ...days("2026-11", [3], { status: "absent" }),
            ...days("2026-11", [4], { status: "leave_paid" }),
            ...days("2026-11", [5], { extra: true, missedPatrols: 2 }),
            ...days("2026-11", [28, 29], { status: "pending" }),
          ],
        }),
        RULES,
      ),
    );
    expect(r.summary).toEqual({
      daysWorked: 2,
      absentDays: 1,
      leaveDays: 1,
      lateMinutes: 24,
      earlyLeaveMinutes: 0,
      missedPatrols: 2,
      extraShifts: 1,
      pendingShifts: 2,
    });
    expect(r.estimate).toBe(true);
    // 300000 + extra 10000 − absent 10000 − late 2 × (10000 × 7 / 720 = 97.2 → 97)
    expect(r.netMinor).toBe(300000n + 10000n - 10000n - 194n);
    expect(r.grossMinor).toBe(310000n);
    expect(r.takenOffMinor).toBe(10194n);
  });

  it("a waived deduction keeps its line at 0 with the reason and the original amount", () => {
    const r = ok(
      calculatePay(
        inputs({
          shifts: days("2026-11", [8], { status: "absent", waived: { absent: "Sick note" } }),
        }),
        RULES,
      ),
    );
    const l = r.lines.find((x) => x.code === "ABSENT")!;
    expect(l.amountMinor).toBe(0n);
    expect(l.waived).toEqual({ reason: "Sick note", originalMinor: -10000n });
  });

  it("the cap adds a CAP line and both flags", () => {
    const r = ok(
      calculatePay(
        inputs({ shifts: days("2026-11", range(1, 20), { status: "absent" }) }),
        rules({ maxDeductionPercent: 50 }),
      ),
    );
    expect(r.capped).toBe(true);
    expect(r.warn).toBe(true);
    expect(r.lines.find((l) => l.code === "CAP")!.amountMinor).toBe(50000n);
    expect(r.takenOffMinor).toBe(150000n);
  });

  it("warns above 30 % taken off, not at or below", () => {
    const at = (absent: number) =>
      ok(
        calculatePay(
          inputs({ shifts: days("2026-11", range(1, absent), { status: "absent" }) }),
          RULES,
        ),
      ).warn;
    expect(at(9)).toBe(false); // 90000 / 300000 = 30 %
    expect(at(10)).toBe(true);
  });

  it("snapshots each daily wage used (salary change → two)", () => {
    const r = ok(
      calculatePay(
        inputs({
          salaries: [
            { effectiveFrom: "2026-01-01", monthlySalaryMinor: 300000n, allowances: [] },
            { effectiveFrom: "2026-11-21", monthlySalaryMinor: 360000n, allowances: [] },
          ],
        }),
        RULES,
      ),
    );
    expect(r.dailyWages.map((w) => [w.from, w.to, w.dailyWageMinor, w.divisor])).toEqual([
      ["2026-11-01", "2026-11-20", 10000n, 30],
      ["2026-11-21", "2026-11-30", 12000n, 30],
    ]);
  });

  it("scheduled-shifts method with only extra shifts falls back to the fixed divisor", () => {
    const r = ok(
      calculatePay(
        inputs({ shifts: days("2026-11", [5], { extra: true }) }),
        rules({ dailyRateMethod: "SCHEDULED_SHIFTS" }),
      ),
    );
    expect(r.lines.find((l) => l.code === "EXTRA_SHIFT")!.amountMinor).toBe(10000n);
  });

  it("is deterministic: same inputs in another order give the same lines", () => {
    const shifts = [
      ...days("2026-11", [3], { missedPatrols: 1 }),
      ...days("2026-11", [1], { missedPatrols: 1 }),
    ];
    const r = rules({
      missedPatrols: { mode: "fixed", amountMinor: "500", percentOfDailyWage: 0, freePerMonth: 1 },
    });
    const a = ok(calculatePay(inputs({ shifts }), r));
    const b = ok(calculatePay(inputs({ shifts: [...shifts].reverse() }), r));
    expect(a.lines).toEqual(b.lines);
    // The first missed patrol of the month (the 1st) is the free one.
    expect(a.lines.find((l) => l.code === "MISSED_PATROL")!.date).toBe("2026-11-03");
  });

  it("no salary → not ok; employed only after the month → nothing", () => {
    expect(calculatePay(inputs({ salaries: [] }), RULES)).toEqual({
      ok: false,
      reason: "no_salary",
    });
    expect(net(inputs({ employment: { start: "2026-12-05", end: null } }))).toBe(0n);
  });
});

describe("helpers", () => {
  it("instalments: equal parts, remainder on the last", () => {
    const a = {
      id: "x",
      kind: "loan" as const,
      direction: "deduct" as const,
      totalMinor: 100000n,
      instalments: 3,
      startPeriod: "2026-10",
      description: "",
    };
    expect([9, 10, 11, 12, 13].map((m) => instalmentFor(a, 2026, m))).toEqual([
      0n,
      33333n,
      33333n,
      33334n,
      0n,
    ]);
    expect(instalmentFor({ ...a, startPeriod: "2026-12" }, 2027, 1)).toBe(33333n);
  });

  it("tiered late: 25 % from 15 min, 50 % from 60 min", () => {
    const tiered = rules({
      late: {
        mode: "tiered",
        graceMinutes: 5,
        tiers: [
          { fromMinutes: 60, percent: 50 },
          { fromMinutes: 15, percent: 25 },
        ],
      },
    }).late;
    expect(lateDeduction(10000n, 720, 10, tiered)).toBe(0n);
    expect(lateDeduction(10000n, 720, 20, tiered)).toBe(2500n);
    expect(lateDeduction(10000n, 720, 90, tiered)).toBe(5000n);
    expect(lateDeduction(10000n, 720, 3, tiered)).toBe(0n);
  });

  it("per-minute late never costs more than the shift", () => {
    expect(lateDeduction(10000n, 720, 2000, RULES.late)).toBe(10000n);
    expect(lateDeduction(10000n, 720, 30, rules({ late: { mode: "none" } }).late)).toBe(0n);
  });
});
