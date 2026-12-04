import { describe, expect, it } from "vitest";
import {
  ActivationCode,
  CompanyProfile,
  COUNTRY_PRESETS,
  defaultTenantSettings,
  Email,
  Password,
  PatrolSettings,
  Pin,
  TenantSettings,
  WIZARD_STEP_SCHEMAS,
} from "../src";

describe("TenantSettings defaults (the Recommended choices)", () => {
  const s = defaultTenantSettings();

  it("matches the spec's recommended values", () => {
    expect(s.strictness).toBe("standard");
    expect(s.workTypes).toEqual(["static"]);
    expect(s.patrols).toMatchObject({
      enabled: true,
      intervalMinutes: 30,
      earlyWindowMinutes: 5,
      graceMinutes: 10,
      mode: "tick",
      alertAfterMissed: 2,
      lowMovementCheck: false,
    });
    expect(s.shiftRules).toMatchObject({
      absentAfterMinutes: 120,
      leaveSiteGraceMinutes: 5,
      maxHoursPerDay: 16,
    });
    expect(s.pay).toMatchObject({
      dailyRateMethod: "FIXED_DAYS",
      fixedDays: 30,
      maxDeductionPercent: 100,
      deductionWarningPercent: 30,
      overtimeMultiplierBp: 10000,
    });
    expect(s.pay.absence).toEqual({ dailyWages: 1, extraPenaltyMinor: "0" });
    expect(s.pay.late.mode).toBe("per_minute");
    expect(s.pay.missedPatrols.mode).toBe("off");
    expect(s.verification.accuracyThresholdM).toBe(50);
  });

  it("round-trips through JSON (what the database stores)", () => {
    expect(TenantSettings.parse(JSON.parse(JSON.stringify(s)))).toEqual(s);
  });

  it("fills in missing nested values from older saved settings", () => {
    const parsed = TenantSettings.parse({ patrols: { intervalMinutes: 45 } });
    expect(parsed.patrols.intervalMinutes).toBe(45);
    expect(parsed.patrols.graceMinutes).toBe(10);
    expect(parsed.pay.fixedDays).toBe(30);
  });

  it("never stores money as a float", () => {
    expect(
      TenantSettings.safeParse({ pay: { absence: { extraPenaltyMinor: "12.5" } } }).success,
    ).toBe(false);
    expect(TenantSettings.safeParse({ pay: { overtimeMultiplierBp: 1.5 } }).success).toBe(false);
  });
});

describe("patrol settings rules (§10.1)", () => {
  it("early + grace must be shorter than the interval", () => {
    expect(
      PatrolSettings.safeParse({ intervalMinutes: 15, earlyWindowMinutes: 5, graceMinutes: 10 })
        .success,
    ).toBe(false);
    expect(
      PatrolSettings.safeParse({ intervalMinutes: 20, earlyWindowMinutes: 5, graceMinutes: 10 })
        .success,
    ).toBe(true);
  });

  it.each([
    [{ intervalMinutes: 10 }],
    [{ intervalMinutes: 121 }],
    [{ earlyWindowMinutes: 16 }],
    [{ graceMinutes: 31 }],
    [{ alertAfterMissed: 0 }],
  ])("rejects out-of-range %j", (input) => {
    expect(PatrolSettings.safeParse(input).success).toBe(false);
  });

  it("the wizard's interval floor keeps the default early+grace valid", () => {
    const rules = WIZARD_STEP_SCHEMAS.rules;
    const base = { shiftRules: {}, patrols: { enabled: true } };
    expect(
      rules.safeParse({ ...base, patrols: { enabled: true, intervalMinutes: 15 } }).success,
    ).toBe(false);
    expect(
      rules.safeParse({ ...base, patrols: { enabled: true, intervalMinutes: 20 } }).success,
    ).toBe(true);
  });
});

describe("company profile", () => {
  it("accepts every country preset", () => {
    for (const c of COUNTRY_PRESETS) {
      const r = CompanyProfile.safeParse({
        name: "Test Security",
        country: c.code,
        timezone: c.timezone,
        currency: c.currency,
        locale: c.locale,
      });
      expect(r.success, c.code).toBe(true);
    }
  });

  it("rejects unknown time zones and currencies", () => {
    const base = { name: "Test Security", country: "SL", locale: "en-SL" };
    expect(
      CompanyProfile.safeParse({ ...base, timezone: "Mars/Base", currency: "SLE" }).success,
    ).toBe(false);
    expect(
      CompanyProfile.safeParse({ ...base, timezone: "Africa/Freetown", currency: "ZZZ1" }).success,
    ).toBe(false);
  });
});

describe("sign-in inputs", () => {
  it("normalises email", () => {
    expect(Email.parse("  Owner@Example.COM ")).toBe("owner@example.com");
  });

  it("requires 10+ character passwords and rejects common ones", () => {
    expect(Password.safeParse("short").success).toBe(false);
    expect(Password.safeParse("password123").success).toBe(false);
    expect(Password.safeParse("guard the gate 24/7").success).toBe(true);
  });

  it("PIN is 4–6 digits", () => {
    expect(Pin.safeParse("1234").success).toBe(true);
    expect(Pin.safeParse("123456").success).toBe(true);
    expect(Pin.safeParse("123").success).toBe(false);
    expect(Pin.safeParse("12a4").success).toBe(false);
  });

  it("activation codes ignore spaces and dashes", () => {
    expect(ActivationCode.parse("1234-5678")).toBe("12345678");
    expect(ActivationCode.parse("1234 5678")).toBe("12345678");
    expect(ActivationCode.safeParse("1234567").success).toBe(false);
  });
});
