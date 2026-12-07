import { describe, expect, it } from "vitest";
import {
  type DunningInput,
  dunningAction,
  effectivePlan,
  guardsCharge,
  hundredthsText,
  PlanInput,
  PlanOverrides,
} from "../src";

const D = (iso: string) => new Date(`${iso}T00:00:00Z`);

describe("guardsCharge — average active guards per day × price (D-099)", () => {
  const table: {
    name: string;
    price: bigint;
    guardDays: number;
    days: number;
    avg: number;
    amount: bigint;
  }[] = [
    {
      name: "40 guards every day of a 30-day month",
      price: 5000n,
      guardDays: 1200,
      days: 30,
      avg: 4000,
      amount: 200000n,
    },
    {
      name: "40 guards for half of the month",
      price: 5000n,
      guardDays: 600,
      days: 30,
      avg: 2000,
      amount: 100000n,
    },
    {
      name: "uneven days: 1,238 guard-days in 31 days",
      price: 5000n,
      guardDays: 1238,
      days: 31,
      avg: 3994,
      amount: 199677n,
    },
    {
      name: "rounds half up once (1 guard-day, 2 days, odd price)",
      price: 101n,
      guardDays: 1,
      days: 2,
      avg: 50,
      amount: 51n,
    },
    { name: "no active guards", price: 5000n, guardDays: 0, days: 28, avg: 0, amount: 0n },
    {
      name: "zero-decimal currency",
      price: 250n,
      guardDays: 310,
      days: 31,
      avg: 1000,
      amount: 2500n,
    },
  ];
  for (const r of table)
    it(r.name, () => {
      const c = guardsCharge(r.price, r.guardDays, r.days);
      expect(c.averageHundredths).toBe(r.avg);
      expect(c.amountMinor).toBe(r.amount);
    });

  it("never uses floats: huge numbers stay exact", () => {
    const c = guardsCharge(999_999_999_999n, 31_000_000, 31);
    expect(c.amountMinor).toBe(999_999_999_999n * 1_000_000n);
  });

  it("prints the average with two decimals", () => {
    expect(hundredthsText(3994)).toBe("39.94");
    expect(hundredthsText(5)).toBe("0.05");
    expect(hundredthsText(4000)).toBe("40.00");
  });
});

describe("dunningAction — past due → grace → paused for non-payment (D-100, D-101)", () => {
  const base: DunningInput = {
    status: "active",
    suspendedFor: null,
    isTrialPlan: false,
    trialEndsAt: null,
    oldestUnpaidDueAt: null,
    graceDays: 7,
    now: D("2026-12-20"),
  };
  const run = (o: Partial<DunningInput>) => dunningAction({ ...base, ...o });

  it("nothing owed, active → no change", () => expect(run({})).toBeNull());
  it("an invoice not yet due → no change", () =>
    expect(run({ oldestUnpaidDueAt: D("2026-12-21") })).toBeNull());
  it("overdue → past due", () =>
    expect(run({ oldestUnpaidDueAt: D("2026-12-15") })).toEqual({
      to: "past_due",
      suspendedFor: null,
      reason: "invoice_overdue",
    }));
  it("already past due inside the grace time → no change", () =>
    expect(run({ status: "past_due", oldestUnpaidDueAt: D("2026-12-15") })).toBeNull());
  it("grace over → paused for non-payment", () =>
    expect(run({ status: "past_due", oldestUnpaidDueAt: D("2026-12-13") })).toEqual({
      to: "suspended",
      suspendedFor: "nonpayment",
      reason: "unpaid_after_grace",
    }));
  it("a company that skipped past due (worker was off) is paused directly", () =>
    expect(run({ oldestUnpaidDueAt: D("2026-12-01") })?.to).toBe("suspended"));
  it("grace 0 pauses on the due date", () =>
    expect(run({ graceDays: 0, oldestUnpaidDueAt: D("2026-12-20") })?.to).toBe("suspended"));
  it("paid → paused for non-payment becomes active again", () =>
    expect(run({ status: "suspended", suspendedFor: "nonpayment" })).toEqual({
      to: "active",
      suspendedFor: null,
      reason: "paid",
    }));
  it("paid → past due becomes active", () =>
    expect(run({ status: "past_due" })?.to).toBe("active"));
  it("a pause made by hand is never touched", () => {
    expect(run({ status: "suspended", suspendedFor: "manual" })).toBeNull();
    expect(
      run({ status: "suspended", suspendedFor: "manual", oldestUnpaidDueAt: D("2026-11-01") }),
    ).toBeNull();
  });
  it("archived is never touched", () =>
    expect(run({ status: "archived", oldestUnpaidDueAt: D("2026-11-01") })).toBeNull());

  it("trial running → no change; trial ended on the trial plan → past due, then paused", () => {
    const trial = { status: "trial" as const, isTrialPlan: true };
    expect(run({ ...trial, trialEndsAt: D("2026-12-25") })).toBeNull();
    expect(run({ ...trial, trialEndsAt: D("2026-12-18") })).toEqual({
      to: "past_due",
      suspendedFor: null,
      reason: "trial_ended",
    });
    expect(run({ status: "past_due", isTrialPlan: true, trialEndsAt: D("2026-12-10") })?.to).toBe(
      "suspended",
    );
  });
  it("converted to a paid plan → active, even from past due after the trial", () => {
    expect(run({ status: "trial", trialEndsAt: D("2026-12-25") })).toEqual({
      to: "active",
      suspendedFor: null,
      reason: "converted",
    });
    expect(run({ status: "past_due", trialEndsAt: D("2026-12-10") })?.to).toBe("active");
    expect(
      run({ status: "suspended", suspendedFor: "nonpayment", trialEndsAt: D("2026-12-01") })?.to,
    ).toBe("active");
  });
  it("paid back while still on a running trial → trial", () =>
    expect(run({ status: "past_due", isTrialPlan: true, trialEndsAt: D("2026-12-25") })?.to).toBe(
      "trial",
    ));
});

describe("plans", () => {
  const plan = PlanInput.parse({
    code: "standard",
    name: "Standard",
    prices: { SLE: "5000" },
    features: {
      clientPortal: true,
      whatsapp: true,
      sms: true,
      patrolPhotoNotes: true,
      patrolVoiceNotes: false,
      faceMatch: false,
    },
    limits: { maxGuards: 500, messageQuotaMonthly: 1000, photoRetentionDaysMax: 90 },
  });

  it("overrides for one company win over the plan", () => {
    const e = effectivePlan(plan, {
      features: { patrolVoiceNotes: true },
      limits: { maxGuards: 800 },
    });
    expect(e.features.patrolVoiceNotes).toBe(true);
    expect(e.features.clientPortal).toBe(true);
    expect(e.limits).toEqual({
      maxGuards: 800,
      messageQuotaMonthly: 1000,
      photoRetentionDaysMax: 90,
    });
    expect(effectivePlan(plan, null).limits.maxGuards).toBe(500);
  });

  it("checks plan codes, prices and limits", () => {
    expect(() => PlanInput.parse({ ...plan, code: "Has Spaces" })).toThrow();
    expect(() => PlanInput.parse({ ...plan, prices: { sle: "5000" } })).toThrow();
    expect(() => PlanInput.parse({ ...plan, prices: { SLE: "50.00" } })).toThrow();
    expect(() =>
      PlanInput.parse({ ...plan, limits: { ...plan.limits, photoRetentionDaysMax: 3 } }),
    ).toThrow();
    expect(PlanOverrides.parse({})).toEqual({ features: {}, limits: {} });
  });
});
