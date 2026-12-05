import { describe, expect, it } from "vitest";
import {
  BulkApproveRequest,
  CorrectionRequest,
  effectiveAttendance,
  GuardEventPayload,
  HARD_REJECT_REASONS,
  impossibleTravel,
  IntegrityReport,
  locationReasons,
  REASON_PENALTY,
  ReviewRequest,
  ROLE_PERMISSIONS,
  sampledForReview,
  TenantSettings,
  VERIFICATION_REASONS,
  verdictFor,
  type EffectiveEvent,
} from "../src";

describe("verdict and score", () => {
  it("rejects on any high-certainty fraud reason, whatever else is there", () => {
    for (const r of HARD_REJECT_REASONS) {
      expect(verdictFor(["POOR_ACCURACY", r])).toMatchObject({ decision: "rejected", score: 0 });
    }
  });

  it("flags ambiguous signals and lowers the score per reason", () => {
    expect(verdictFor(["POOR_ACCURACY"])).toEqual({
      decision: "flagged",
      score: 80,
      reasons: ["POOR_ACCURACY"],
    });
    expect(verdictFor(["OUTSIDE_BOUNDARY", "IMPOSSIBLE_TRAVEL", "QR_ONLY"]).score).toBe(0);
  });

  it("accepts a clean event with 100 and removes repeated reasons", () => {
    expect(verdictFor([])).toEqual({ decision: "accepted", score: 100, reasons: [] });
    expect(verdictFor(["NO_SHIFT", "NO_SHIFT"]).reasons).toEqual(["NO_SHIFT"]);
  });

  it("has a penalty for every reason", () => {
    for (const r of VERIFICATION_REASONS) expect(REASON_PENALTY[r], r).toBeGreaterThan(0);
  });
});

describe("location evidence", () => {
  const base = {
    location: { accuracyM: 12, mocked: false },
    distanceM: 0,
    accuracyThresholdM: 50,
    boundaryBufferM: 100,
    qr: null,
    qrRequired: false,
  } as const;

  it("is clean inside the boundary with a good fix", () => {
    expect(locationReasons(base)).toEqual([]);
  });

  it("allows the buffer around the boundary, flags beyond it", () => {
    expect(locationReasons({ ...base, distanceM: 100 })).toEqual([]);
    expect(locationReasons({ ...base, distanceM: 101 })).toEqual(["OUTSIDE_BOUNDARY"]);
  });

  it("always rejects a fake GPS app, even with a valid QR scan", () => {
    expect(
      locationReasons({ ...base, location: { accuracyM: 5, mocked: true }, qr: "valid" }),
    ).toContain("MOCK_LOCATION");
  });

  it("QR stands in for weak or missing GPS but is flagged QR_ONLY, never accepted alone", () => {
    expect(locationReasons({ ...base, location: null, distanceM: null, qr: "valid" })).toEqual([
      "QR_ONLY",
    ]);
    expect(
      locationReasons({ ...base, location: { accuracyM: 300, mocked: false }, qr: "valid" }),
    ).toEqual(["QR_ONLY"]);
    expect(verdictFor(["QR_ONLY"]).decision).toBe("flagged");
  });

  it("flags a QR code that is unknown or from another site", () => {
    expect(locationReasons({ ...base, qr: "invalid" })).toEqual(["QR_INVALID"]);
    expect(locationReasons({ ...base, qr: "wrong_site" })).toEqual(["QR_WRONG_SITE"]);
  });

  it("flags a missing scan at Maximum strictness", () => {
    expect(locationReasons({ ...base, qrRequired: true })).toEqual(["QR_MISSING"]);
    expect(locationReasons({ ...base, qrRequired: true, qr: "valid" })).toEqual([]);
  });

  it("flags no GPS and weak GPS without a QR scan", () => {
    expect(locationReasons({ ...base, location: null, distanceM: null })).toEqual(["NO_LOCATION"]);
    expect(locationReasons({ ...base, location: { accuracyM: 80, mocked: false } })).toEqual([
      "POOR_ACCURACY",
    ]);
  });
});

describe("impossible travel", () => {
  const args = { accuracyM: 10, previousAccuracyM: 10, maxSpeedKmh: 150 };

  it("flags 100 km in 20 minutes (300 km/h)", () => {
    expect(impossibleTravel({ ...args, distanceM: 100_000, seconds: 1200 })).toBe(true);
  });

  it("allows a fast car (100 km in an hour)", () => {
    expect(impossibleTravel({ ...args, distanceM: 100_000, seconds: 3600 })).toBe(false);
  });

  it("forgives GPS error and tiny gaps", () => {
    expect(impossibleTravel({ ...args, distanceM: 15, seconds: 1 })).toBe(false);
    expect(impossibleTravel({ ...args, distanceM: 1500, seconds: 30 })).toBe(false);
    expect(impossibleTravel({ ...args, distanceM: 5000, seconds: 30 })).toBe(true);
  });

  it("works whichever event is earlier (offline events arrive out of order)", () => {
    expect(impossibleTravel({ ...args, distanceM: 100_000, seconds: -1200 })).toBe(true);
  });
});

describe("random check", () => {
  it("samples the configured share of rolls", () => {
    const hits = Array.from({ length: 10_000 }, (_, roll) => sampledForReview(5, roll)).filter(
      Boolean,
    ).length;
    expect(hits).toBe(500);
    expect(sampledForReview(0, 0)).toBe(false);
    expect(sampledForReview(100, 9999)).toBe(true);
  });
});

describe("final clock-in/out times (effective attendance)", () => {
  const shift = {
    startAt: new Date("2026-12-05T06:00:00Z"),
    endAt: new Date("2026-12-05T18:00:00Z"),
  };
  const ev = (over: Partial<EffectiveEvent> & Pick<EffectiveEvent, "type" | "trustedTime">) =>
    ({
      id: over.id ?? `${over.type}-${over.trustedTime.toISOString()}`,
      decision: "accepted",
      review: null,
      ...over,
    }) as EffectiveEvent;
  const at = (hhmm: string) => new Date(`2026-12-05T${hhmm}:00Z`);

  it("uses the first clock-in and the last clock-out", () => {
    const r = effectiveAttendance({
      events: [
        ev({ type: "CLOCK_IN", trustedTime: at("06:10") }),
        ev({ type: "CLOCK_IN", trustedTime: at("06:12") }),
        ev({ type: "CLOCK_OUT", trustedTime: at("17:00") }),
        ev({ type: "CLOCK_OUT", trustedTime: at("17:40") }),
      ],
      corrections: [],
      shift,
      lateAfterMinutes: 5,
    });
    expect(r.clockIn?.time).toEqual(at("06:10"));
    expect(r.clockOut?.time).toEqual(at("17:40"));
    expect(r).toMatchObject({ lateMinutes: 10, earlyLeaveMinutes: 20, status: "completed" });
    expect(r.corrected).toBe(false);
  });

  it("is not late within the grace minutes", () => {
    const r = effectiveAttendance({
      events: [ev({ type: "CLOCK_IN", trustedTime: at("06:04") })],
      corrections: [],
      shift,
      lateAfterMinutes: 5,
    });
    expect(r).toMatchObject({ lateMinutes: 0, earlyLeaveMinutes: null, status: "on_duty" });
  });

  it("flagged events count for now; rejected ones (by the server or a person) never do", () => {
    const r = effectiveAttendance({
      events: [
        ev({ type: "CLOCK_IN", trustedTime: at("05:00"), decision: "rejected" }),
        ev({ type: "CLOCK_IN", trustedTime: at("05:30"), decision: "flagged", review: "rejected" }),
        ev({ type: "CLOCK_IN", trustedTime: at("06:20"), decision: "flagged" }),
      ],
      corrections: [],
      shift,
      lateAfterMinutes: 5,
    });
    expect(r.clockIn?.time).toEqual(at("06:20"));
    expect(r.lateMinutes).toBe(20);
  });

  it("a correction wins over events, the latest correction wins, and the original stays visible", () => {
    const r = effectiveAttendance({
      events: [ev({ type: "CLOCK_IN", trustedTime: at("06:30") })],
      corrections: [
        { kind: "set_in", time: at("06:15"), createdAt: at("09:00") },
        { kind: "set_in", time: at("06:00"), createdAt: at("10:00") },
      ],
      shift,
      lateAfterMinutes: 5,
    });
    expect(r.clockIn).toEqual({ time: at("06:00"), source: "correction", eventId: null });
    expect(r.original.clockIn).toEqual(at("06:30"));
    expect(r).toMatchObject({ corrected: true, lateMinutes: 0 });
  });

  it("adds a missed clock-out, or clears a wrong clock-in", () => {
    const added = effectiveAttendance({
      events: [ev({ type: "CLOCK_IN", trustedTime: at("06:00") })],
      corrections: [{ kind: "set_out", time: at("18:00"), createdAt: at("19:00") }],
      shift,
      lateAfterMinutes: 5,
    });
    expect(added).toMatchObject({ status: "completed", earlyLeaveMinutes: 0 });
    const cleared = effectiveAttendance({
      events: [ev({ type: "CLOCK_IN", trustedTime: at("06:00") })],
      corrections: [{ kind: "clear_in", time: null, createdAt: at("07:00") }],
      shift,
      lateAfterMinutes: 5,
    });
    expect(cleared).toMatchObject({ clockIn: null, status: null, lateMinutes: null });
  });

  it("ignores a clock-out from before the clock-in", () => {
    const r = effectiveAttendance({
      events: [
        ev({ type: "CLOCK_OUT", trustedTime: at("05:00") }),
        ev({ type: "CLOCK_IN", trustedTime: at("06:00") }),
      ],
      corrections: [],
      shift,
      lateAfterMinutes: 5,
    });
    expect(r).toMatchObject({ clockOut: null, status: "on_duty" });
  });
});

describe("request shapes", () => {
  it("needs a reason to reject, not to approve", () => {
    expect(ReviewRequest.safeParse({ outcome: "approved" }).success).toBe(true);
    expect(ReviewRequest.safeParse({ outcome: "rejected" }).success).toBe(false);
    expect(
      ReviewRequest.safeParse({ outcome: "rejected", note: "Not him in the photo" }).success,
    ).toBe(true);
  });

  it("corrections always need a reason, and a time only when setting one", () => {
    const ok = { kind: "set_in", time: "2026-12-05T06:00:00Z", reason: "Phone was broken" };
    expect(CorrectionRequest.safeParse(ok).success).toBe(true);
    expect(CorrectionRequest.safeParse({ ...ok, reason: "" }).success).toBe(false);
    expect(CorrectionRequest.safeParse({ ...ok, time: null }).success).toBe(false);
    expect(
      CorrectionRequest.safeParse({ kind: "clear_out", reason: "Pressed by mistake" }).success,
    ).toBe(true);
    expect(
      CorrectionRequest.safeParse({ kind: "clear_out", time: ok.time, reason: "x".repeat(5) })
        .success,
    ).toBe(false);
  });

  it("bulk approval is capped at 100", () => {
    const ids = Array.from({ length: 101 }, () => "0193a000-0000-7000-8000-000000000000");
    expect(BulkApproveRequest.safeParse({ eventIds: ids }).success).toBe(false);
  });

  it("older apps without the qr field still parse (field is optional)", () => {
    const payload = {
      v: 1,
      id: "0193a000-0000-7000-8000-000000000001",
      type: "CLOCK_IN",
      deviceId: "0193a000-0000-7000-8000-000000000002",
      assignmentId: null,
      clientTime: "2026-12-05T06:00:00Z",
      clock: { bootId: "bc:1", elapsedMs: 1000 },
      location: null,
      selfie: null,
      offline: false,
      appVersion: "1.0.0",
    };
    expect(GuardEventPayload.safeParse(payload).success).toBe(true);
    expect(GuardEventPayload.safeParse({ ...payload, qr: { code: "GO1:ABC" } }).success).toBe(true);
  });

  it("integrity report is either a token with its nonce, or 'unavailable'", () => {
    expect(IntegrityReport.safeParse({ outcome: "unavailable", error: "no play" }).success).toBe(
      true,
    );
    expect(IntegrityReport.safeParse({ outcome: "token", token: "abcdefghijk" }).success).toBe(
      false,
    );
  });

  it("new settings have safe defaults", () => {
    const s = TenantSettings.parse({});
    expect(s.verification.maxSpeedKmh).toBe(150);
    expect(s.attendance.reviewSamplePercent).toBe(5);
  });

  it("only owners, admins and ops managers may correct times (supervisors only review)", () => {
    expect(ROLE_PERMISSIONS.OWNER).toContain("attendance.correct");
    expect(ROLE_PERMISSIONS.ADMIN).toContain("attendance.correct");
    expect(ROLE_PERMISSIONS.OPS_MANAGER).toContain("attendance.correct");
    expect(ROLE_PERMISSIONS.SUPERVISOR).toContain("attendance.review");
    expect(ROLE_PERMISSIONS.SUPERVISOR).not.toContain("attendance.correct");
    expect(ROLE_PERMISSIONS.PAYROLL).not.toContain("attendance.correct");
  });
});
