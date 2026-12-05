import { describe, expect, it } from "vitest";
import {
  circlePolygon,
  clockTampered,
  compareVersions,
  computeTrustedTime,
  defaultTenantSettings,
  distanceToPolygonM,
  GuardEventPayload,
  pointInRing,
  TenantSettings,
  type GeoPolygon,
  type Position,
} from "../src";

const FREETOWN: Position = [-13.2317, 8.4657];
const now = new Date("2026-12-04T08:00:00Z");

describe("trusted time (spec §9.5)", () => {
  const loc = (fixTime: number | null) => ({
    lat: 8.4657,
    lon: -13.2317,
    accuracyM: 10,
    fixTime,
    mocked: false,
  });

  it("an event sent right away uses the server's time", () => {
    const t = computeTrustedTime({
      now,
      batchClock: { bootId: "7", elapsedMs: 1_000_500 },
      event: { clock: { bootId: "7", elapsedMs: 1_000_000 }, location: null },
      anchor: null,
    });
    expect(t).toEqual({ time: now, source: "server" });
  });

  it("an offline event from the same boot is dated by the phone's monotonic clock", () => {
    // Clocked in offline 3 hours ago, phone not restarted since.
    const t = computeTrustedTime({
      now,
      batchClock: { bootId: "7", elapsedMs: 20_000_000 },
      event: { clock: { bootId: "7", elapsedMs: 20_000_000 - 3 * 3600_000 }, location: null },
      anchor: null,
    });
    expect(t.source).toBe("monotonic_anchor");
    expect(t.time.toISOString()).toBe("2026-12-04T05:00:00.000Z");
  });

  it("after a restart, uses the stored anchor for the event's boot", () => {
    const t = computeTrustedTime({
      now,
      batchClock: { bootId: "8", elapsedMs: 60_000 },
      event: { clock: { bootId: "7", elapsedMs: 5_000_000 }, location: loc(null) },
      anchor: {
        bootId: "7",
        elapsedMs: 4_000_000,
        serverTime: new Date("2026-12-04T06:00:00Z"),
      },
    });
    expect(t.source).toBe("monotonic_anchor");
    expect(t.time.toISOString()).toBe("2026-12-04T06:16:40.000Z");
  });

  it("after a restart with no anchor, falls back to the GNSS fix time", () => {
    const fix = Date.parse("2026-12-04T07:10:00Z");
    const t = computeTrustedTime({
      now,
      batchClock: { bootId: "8", elapsedMs: 60_000 },
      event: { clock: { bootId: "7", elapsedMs: 5_000_000 }, location: loc(fix) },
      anchor: null,
    });
    expect(t).toEqual({ time: new Date(fix), source: "gnss" });
  });

  it("with nothing to go on, the time is unverified", () => {
    const t = computeTrustedTime({
      now,
      batchClock: { bootId: "8", elapsedMs: 60_000 },
      event: { clock: { bootId: "7", elapsedMs: 5_000_000 }, location: null },
      anchor: null,
    });
    expect(t).toEqual({ time: now, source: "unverified" });
  });

  it("refuses impossible readings (event 'later' than now in the same boot, far-future GNSS)", () => {
    const t = computeTrustedTime({
      now,
      batchClock: { bootId: "7", elapsedMs: 1_000 },
      event: {
        clock: { bootId: "7", elapsedMs: 9_000_000 },
        location: loc(Date.parse("2027-06-01T00:00:00Z")),
      },
      anchor: null,
    });
    expect(t.source).toBe("unverified");
  });

  it("a phone clock more than 2 minutes off is 'clock tampered'", () => {
    const trusted = { time: now, source: "server" as const };
    expect(clockTampered("2026-12-04T08:01:30Z", trusted)).toBe(false);
    expect(clockTampered("2026-12-04T08:02:01Z", trusted)).toBe(true);
    expect(clockTampered("2026-12-04T07:40:00+00:00", trusted)).toBe(true);
    // Can't tell when the time itself is unverified.
    expect(clockTampered("2020-01-01T00:00:00Z", { time: now, source: "unverified" })).toBe(false);
  });
});

describe("distance to the site boundary", () => {
  const circle = circlePolygon(FREETOWN, 100);
  const square: GeoPolygon = {
    type: "Polygon",
    coordinates: [
      [
        [0, 0],
        [0.001, 0],
        [0.001, 0.001],
        [0, 0.001],
        [0, 0],
      ],
    ],
  };

  it("is 0 inside", () => {
    expect(distanceToPolygonM(FREETOWN, circle)).toBe(0);
    expect(pointInRing([0.0005, 0.0005], square.coordinates[0]!)).toBe(true);
  });

  it("measures to the nearest edge outside", () => {
    // 0.001° of latitude ≈ 110.6 m; a point 0.001° north of the square's top edge.
    expect(distanceToPolygonM([0.0005, 0.002], square)).toBeCloseTo(110.6, 0);
    // 420 m from the centre of a 100 m circle ⇒ ~320 m from its edge.
    const p: Position = [FREETOWN[0], FREETOWN[1] + 420 / 110_600];
    expect(distanceToPolygonM(p, circle)).toBeGreaterThan(315);
    expect(distanceToPolygonM(p, circle)).toBeLessThan(325);
  });
});

describe("event payload", () => {
  const base = {
    v: 1,
    id: "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
    type: "CLOCK_IN",
    deviceId: "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c",
    assignmentId: null,
    clientTime: "2026-12-04T08:00:00.000Z",
    clock: { bootId: "12", elapsedMs: 123456 },
    location: { lat: 8.46, lon: -13.23, accuracyM: 12.5, fixTime: 1796371200000, mocked: false },
    selfie: null,
    offline: false,
    appVersion: "1.0.0",
  };

  it("accepts a well-formed event and refuses unknown types", () => {
    expect(GuardEventPayload.safeParse(base).success).toBe(true);
    expect(GuardEventPayload.safeParse({ ...base, type: "PATROL" }).success).toBe(false);
    expect(GuardEventPayload.safeParse({ ...base, v: 2 }).success).toBe(false);
  });
});

describe("app versions (force update)", () => {
  it("compares numerically", () => {
    expect(compareVersions("1.2.10", "1.3.0")).toBe(-1);
    expect(compareVersions("1.10.0", "1.9.9")).toBe(1);
    expect(compareVersions("1.0", "1.0.0")).toBe(0);
    expect(compareVersions("2.0.0-beta", "2.0.0")).toBe(0);
    expect(compareVersions("junk", "0.0.1")).toBe(-1);
  });
});

describe("attendance settings", () => {
  it("keeps selfies 90 days by default and has no help phone", () => {
    expect(defaultTenantSettings().attendance).toEqual({
      selfieRetentionDays: 90,
      helpPhone: null,
      reviewSamplePercent: 5,
    });
  });

  it("checks the help phone and the retention range", () => {
    expect(TenantSettings.safeParse({ attendance: { helpPhone: "+232 76 123456" } }).success).toBe(
      true,
    );
    expect(TenantSettings.safeParse({ attendance: { helpPhone: "call me" } }).success).toBe(false);
    expect(TenantSettings.safeParse({ attendance: { selfieRetentionDays: 3 } }).success).toBe(
      false,
    );
  });
});
