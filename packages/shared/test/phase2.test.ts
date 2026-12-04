import { describe, expect, it } from "vitest";
import {
  addDays,
  checkConflicts,
  circlePolygon,
  defaultTenantSettings,
  distanceM,
  expandRoster,
  GeoPolygon,
  mapImportHeaders,
  normalizePhone,
  parseImportDate,
  parseImportRow,
  parseSalary,
  payroll,
  polygonCenter,
  resolvePatrolSettings,
  ringAreaM2,
  RosterTemplateInput,
  startOfWeek,
  zodToFieldErrors,
  zonedToUtc,
  type Position,
} from "../src";

const FREETOWN: Position = [-13.2317, 8.4657];

describe("time zones", () => {
  it("Freetown is UTC+0, Lagos UTC+1", () => {
    expect(zonedToUtc("2026-12-04", "06:00", "Africa/Freetown").toISOString()).toBe(
      "2026-12-04T06:00:00.000Z",
    );
    expect(zonedToUtc("2026-12-04", "06:00", "Africa/Lagos").toISOString()).toBe(
      "2026-12-04T05:00:00.000Z",
    );
  });

  it("handles daylight saving (London)", () => {
    expect(zonedToUtc("2026-07-01", "06:00", "Europe/London").toISOString()).toBe(
      "2026-07-01T05:00:00.000Z",
    );
    // 01:30 does not exist on the spring-forward night: moved forward to a real time.
    const gap = zonedToUtc("2026-03-29", "01:30", "Europe/London");
    expect(gap.toISOString()).toBe("2026-03-29T01:30:00.000Z");
    // 01:30 happens twice on the fall-back night: the earlier one is used.
    expect(zonedToUtc("2026-10-25", "01:30", "Europe/London").toISOString()).toBe(
      "2026-10-25T00:30:00.000Z",
    );
  });

  it("weeks start on Monday", () => {
    expect(startOfWeek("2026-12-06")).toBe("2026-11-30"); // Sunday
    expect(startOfWeek("2026-12-04")).toBe("2026-11-30"); // Friday
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
  });
});

describe("site boundaries", () => {
  it("a 100 m circle has about the right size", () => {
    const c = circlePolygon(FREETOWN, 100);
    expect(GeoPolygon.safeParse(c).success).toBe(true);
    const area = ringAreaM2(c.coordinates[0]!);
    expect(area).toBeGreaterThan(30_000);
    expect(area).toBeLessThan(32_000); // π·100² ≈ 31,416
    expect(distanceM(FREETOWN, polygonCenter(c))).toBeLessThan(1);
  });

  it("rejects open, crossing, tiny and huge shapes in plain words", () => {
    const [lon, lat] = FREETOWN;
    const d = 0.001;
    const open = {
      type: "Polygon",
      coordinates: [
        [
          [lon, lat],
          [lon + d, lat],
          [lon + d, lat + d],
          [lon, lat + d],
        ],
      ],
    };
    const bowTie = {
      type: "Polygon",
      coordinates: [
        [
          [lon, lat],
          [lon + d, lat + d],
          [lon + d, lat],
          [lon, lat + d],
          [lon, lat],
        ],
      ],
    };
    const messages = (v: unknown) => {
      const r = GeoPolygon.safeParse(v);
      return r.success ? [] : zodToFieldErrors(r.error).map((e) => e.message);
    };
    expect(messages(open)).toEqual(["The boundary must be a closed shape"]);
    expect(messages(bowTie)).toEqual(["The boundary lines cross. Draw it again"]);
    expect(messages(circlePolygon(FREETOWN, 3))).toEqual([
      "The boundary is too small for phone GPS",
    ]);
    expect(messages(circlePolygon(FREETOWN, 5000))).toEqual([
      "The boundary is too big. Draw only the site",
    ]);
  });
});

describe("patrol settings: company → site → post", () => {
  const company = defaultTenantSettings().patrols;

  it("the most specific value wins and says where it came from", () => {
    const r = resolvePatrolSettings(company, { intervalMinutes: 45 }, { graceMinutes: 15 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.settings).toMatchObject({
      intervalMinutes: 45,
      graceMinutes: 15,
      earlyWindowMinutes: 5,
    });
    expect(r.value.source).toMatchObject({
      intervalMinutes: "site",
      graceMinutes: "post",
      earlyWindowMinutes: "company",
    });
  });

  it("refuses a mix where early + grace is not shorter than the interval", () => {
    const r = resolvePatrolSettings(company, { intervalMinutes: 15 }, { graceMinutes: 10 });
    expect(r).toEqual({
      ok: false,
      message: "Early time plus grace must be shorter than the time between patrols",
    });
  });
});

describe("daily wage (§11.2)", () => {
  const base = { monthlySalaryMinor: 300_000n, fixedDays: 30, year: 2026, month: 2 };

  it("FIXED_DAYS: 3,000 ÷ 30 = 100.00", () => {
    expect(payroll.dailyWage({ ...base, method: "FIXED_DAYS" })).toMatchObject({
      ok: true,
      amountMinor: 10_000n,
      divisor: 30,
      estimate: false,
    });
  });

  it("FIXED_DAYS 26 rounds half-up to the minor unit", () => {
    // 300000 / 26 = 11538.46… → 11538
    expect(payroll.dailyWage({ ...base, method: "FIXED_DAYS", fixedDays: 26 })).toMatchObject({
      amountMinor: 11_538n,
    });
    // 200001 / 2 = 100000.5 → 100001
    expect(
      payroll.dailyWage({
        ...base,
        monthlySalaryMinor: 200_001n,
        fixedDays: 20,
        method: "FIXED_DAYS",
      }),
    ).toMatchObject({ amountMinor: 10_000n });
  });

  it("CALENDAR_DAYS uses 28, 30 and 31-day months", () => {
    const m = (month: number) =>
      payroll.dailyWage({ ...base, method: "CALENDAR_DAYS", month }) as {
        divisor: number;
        amountMinor: bigint;
      };
    expect(m(2).divisor).toBe(28);
    expect(m(2).amountMinor).toBe(10_714n); // 300000/28 = 10714.28
    expect(m(4).divisor).toBe(30);
    expect(m(12).divisor).toBe(31);
    expect(m(12).amountMinor).toBe(9_677n); // 9677.41
    expect(payroll.dailyWage({ ...base, year: 2028, method: "CALENDAR_DAYS" })).toMatchObject({
      divisor: 29,
    });
  });

  it("SCHEDULED_SHIFTS is an estimate and needs at least one shift", () => {
    expect(
      payroll.dailyWage({ ...base, method: "SCHEDULED_SHIFTS", scheduledWorkDays: 15 }),
    ).toMatchObject({ amountMinor: 20_000n, estimate: true });
    expect(
      payroll.dailyWage({ ...base, method: "SCHEDULED_SHIFTS", scheduledWorkDays: 0 }),
    ).toEqual({
      ok: false,
      reason: "no_shifts_scheduled",
    });
  });

  it("long shifts can count as two days", () => {
    expect(payroll.countWorkDays([720, 720, 1440], null)).toBe(3);
    expect(payroll.countWorkDays([720, 720, 1440], 16)).toBe(4);
  });
});

describe("shift patterns", () => {
  const tpl = RosterTemplateInput.parse({
    siteId: "0190a8b0-0000-7000-8000-000000000001",
    name: "Day",
    startTime: "18:00",
    durationMinutes: 720,
    rule: { kind: "daily" },
    activeFrom: "2026-12-01",
  });

  it("daily night shifts cross midnight in the site's time zone", () => {
    const occ = expandRoster(tpl, "2026-12-01", "2026-12-07", "Africa/Lagos");
    expect(occ).toHaveLength(7);
    expect(occ[0]!.startAt.toISOString()).toBe("2026-12-01T17:00:00.000Z");
    expect(occ[0]!.endAt.toISOString()).toBe("2026-12-02T05:00:00.000Z");
  });

  it("weekdays and 4-on/4-off rotations", () => {
    const weekdays = expandRoster(
      { ...tpl, activeFrom: "2026-11-01", rule: { kind: "weekdays", days: [1, 3, 5] } },
      "2026-11-30",
      "2026-12-06",
      "Africa/Freetown",
    );
    expect(weekdays.map((o) => o.date)).toEqual(["2026-11-30", "2026-12-02", "2026-12-04"]);
    const rotation = expandRoster(
      { ...tpl, rule: { kind: "rotation", onDays: 4, offDays: 4, anchorDate: "2026-12-01" } },
      "2026-11-28",
      "2026-12-12",
      "Africa/Freetown",
    );
    expect(rotation.map((o) => o.date)).toEqual([
      "2026-12-01",
      "2026-12-02",
      "2026-12-03",
      "2026-12-04",
      "2026-12-09",
      "2026-12-10",
      "2026-12-11",
      "2026-12-12",
    ]);
  });

  it("respects the active dates", () => {
    const occ = expandRoster(
      { ...tpl, activeUntil: "2026-12-03" },
      "2026-11-25",
      "2026-12-31",
      "UTC",
    );
    expect(occ.map((o) => o.date)).toEqual(["2026-12-01", "2026-12-02", "2026-12-03"]);
  });

  it("refuses an end date before the start", () => {
    const r = RosterTemplateInput.safeParse({ ...tpl, activeUntil: "2026-11-01" });
    expect(r.success).toBe(false);
  });
});

describe("conflict checks", () => {
  const at = (h: number) => new Date(Date.UTC(2026, 11, 4) + h * 3_600_000);
  const shift = (from: number, to: number) => ({ startAt: at(from), endAt: at(to) });
  const rules = {
    doubleShiftPolicy: "needs_approval",
    maxHoursPerDay: 16,
    minRestHours: 8,
  } as const;

  it("blocks overlaps", () => {
    const r = checkConflicts(shift(10, 22), [shift(6, 18)], rules);
    expect(r.blocks.map((b) => b.code)).toEqual(["OVERLAP"]);
  });

  it("a back-to-back shift is a second shift that may need approval", () => {
    const r = checkConflicts(shift(18, 30), [shift(6, 18)], rules);
    expect(r.isSecondShift).toBe(true);
    expect(r.needsApproval).toBe(true);
    expect(r.blocks).toEqual([]);
    expect(r.warnings.map((w) => w.code)).toEqual([
      "SECOND_SHIFT_NEEDS_APPROVAL",
      "TOO_MANY_HOURS",
    ]);
    expect(
      checkConflicts(shift(18, 22), [shift(6, 18)], {
        ...rules,
        doubleShiftPolicy: "not_allowed",
      }).blocks.map((b) => b.code),
    ).toEqual(["SECOND_SHIFT_NOT_ALLOWED"]);
    const allowed = checkConflicts(shift(18, 22), [shift(6, 18)], {
      ...rules,
      doubleShiftPolicy: "allowed",
    });
    expect(allowed).toMatchObject({
      isSecondShift: true,
      needsApproval: false,
      blocks: [],
      warnings: [],
    });
  });

  it("warns about too little rest", () => {
    // 06–14 then 18–02: only 4 hours of rest, 16 hours in the day (allowed).
    const r = checkConflicts(shift(18, 26), [shift(6, 14)], rules);
    expect(r.warnings).toEqual([
      expect.objectContaining({ code: "SHORT_REST", params: { hours: 4, minHours: 8 } }),
    ]);
  });

  it("a normal next-day shift is fine", () => {
    expect(checkConflicts(shift(30, 42), [shift(6, 18)], rules)).toMatchObject({
      blocks: [],
      warnings: [],
      isSecondShift: false,
    });
  });
});

describe("staff import", () => {
  it("matches headers loosely and lists what is missing", () => {
    const r = mapImportHeaders(["Name", "BADGE_NUMBER", "Monthly Salary", "Shoe size"]);
    expect(r.columns).toEqual(["fullName", "badgeNumber", "monthlySalary", null]);
    expect(r.missing).toEqual([]);
    expect(r.unknown).toEqual(["Shoe size"]);
    expect(mapImportHeaders(["Name"]).missing).toEqual(["Badge number"]);
  });

  it("parses a good row", () => {
    const r = parseImportRow(
      2,
      {
        fullName: " Aminata Kamara ",
        badgeNumber: "g-0001",
        phone: "+232 76 123 456",
        monthlySalary: "3,000",
        salaryFrom: "1/12/2026",
        language: "Krio",
      },
      "SLE",
    );
    expect(r).toEqual({
      ok: true,
      value: {
        row: 2,
        fullName: "Aminata Kamara",
        badgeNumber: "G-0001",
        phone: "+23276123456",
        salaryMinor: "300000",
        salaryFrom: "2026-12-01",
        homeSite: null,
        employmentStart: null,
        language: "kri",
      },
    });
  });

  it("explains every problem in a bad row", () => {
    const r = parseImportRow(
      7,
      {
        fullName: "A",
        badgeNumber: "",
        phone: "12",
        monthlySalary: "lots",
        salaryFrom: "31/02/2026",
      },
      "SLE",
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.map((e) => `${e.column}: ${e.message}`)).toEqual([
      "Full name: Type the full name",
      "Badge number: Please type a badge number",
      "Phone: Check the phone number",
      "Monthly salary: Type the amount as a number, like 3000",
      "Salary starts from: Use a date like 31/12/2026",
    ]);
  });

  it("dates, phones and salaries", () => {
    expect(parseImportDate("2026-12-31")).toBe("2026-12-31");
    expect(parseImportDate("31-12-2026")).toBe("2026-12-31");
    expect(parseImportDate("12/31/2026")).toBeNull();
    expect(normalizePhone(" (076) 123-456 ")).toBe("076123456");
    expect(parseSalary("0", "SLE")).toEqual({
      ok: false,
      message: "The salary must be more than 0",
    });
    expect(parseSalary("3000.555", "SLE").ok).toBe(false);
  });
});
