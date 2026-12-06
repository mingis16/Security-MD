import { describe, expect, it } from "vitest";
import {
  applyClock,
  applyPoints,
  classifyPoint,
  defaultTenantSettings,
  distanceM,
  GuardEventPayload,
  initialPresence,
  keepPoint,
  livePin,
  nextPresenceCheck,
  PingBatchPayload,
  pingTime,
  planPresenceChecks,
  presenceDueBy,
  type PinInput,
  type PresenceState,
  TenantSettings,
} from "../src";

const T0 = new Date("2026-12-06T08:00:00.000Z");
const at = (min: number) => new Date(T0.getTime() + min * 60_000);
const GRACE = 5 * 60_000;
const LOST = 10 * 60_000;

describe("tracking settings (Phase 6)", () => {
  it("defaults: on, 2-minute uploads, lost after 10 min, warn the guard, presence checks off", () => {
    expect(defaultTenantSettings().tracking).toEqual({
      enabled: true,
      uploadEverySeconds: 120,
      trackingLostMinutes: 10,
      warnGuardOutside: true,
      presenceChecks: { enabled: false, perShift: 2, answerMinutes: 3 },
    });
  });
  it("old settings documents without the section still parse", () => {
    expect(TenantSettings.parse({ version: 1 }).tracking.enabled).toBe(true);
  });
  it("refuses out-of-range values", () => {
    expect(() => TenantSettings.parse({ tracking: { uploadEverySeconds: 10 } })).toThrow();
    expect(() => TenantSettings.parse({ tracking: { trackingLostMinutes: 2 } })).toThrow();
  });
});

describe("dating points with the monotonic clock", () => {
  const now = new Date("2026-12-06T10:00:00.000Z");
  it("same switch-on: counted back from now", () => {
    expect(
      pingTime({
        now,
        clock: { bootId: "b1", elapsedMs: 1_000_000 },
        bootId: "b1",
        elapsedMs: 880_000,
        anchor: null,
      })?.toISOString(),
    ).toBe("2026-12-06T09:58:00.000Z");
  });
  it("earlier switch-on: from that boot's anchor; no anchor ⇒ can't be dated", () => {
    const anchor = {
      bootId: "b0",
      elapsedMs: 50_000,
      serverTime: new Date("2026-12-06T09:00:00Z"),
    };
    expect(
      pingTime({
        now,
        clock: { bootId: "b1", elapsedMs: 10_000 },
        bootId: "b0",
        elapsedMs: 110_000,
        anchor,
      })?.toISOString(),
    ).toBe("2026-12-06T09:01:00.000Z");
    expect(
      pingTime({
        now,
        clock: { bootId: "b1", elapsedMs: 10_000 },
        bootId: "b0",
        elapsedMs: 110_000,
        anchor: null,
      }),
    ).toBeNull();
  });
  it("refuses points from the future or more than 3 days old", () => {
    const clock = { bootId: "b1", elapsedMs: 1_000_000 };
    expect(pingTime({ now, clock, bootId: "b1", elapsedMs: 1_100_000, anchor: null })).toBeNull();
    const old = { bootId: "b0", elapsedMs: 0, serverTime: new Date("2026-12-01T00:00:00Z") };
    expect(pingTime({ now, clock, bootId: "b0", elapsedMs: 1, anchor: old })).toBeNull();
  });
});

describe("inside / outside", () => {
  it("inside within the buffer, outside only when certain, weak fixes decide nothing", () => {
    expect(classifyPoint(0, 10, 100)).toBe("inside");
    expect(classifyPoint(90, 40, 100)).toBe("inside");
    expect(classifyPoint(180, 40, 100)).toBe("outside");
    expect(classifyPoint(130, 40, 100)).toBe("unsure"); // could still be within the buffer
    expect(classifyPoint(2000, 200, 100)).toBe("unsure"); // fix too weak
  });
});

describe("left site after the grace time, came back, tracking lost (spec §9.7)", () => {
  const inside = (m: number) => ({ at: at(m), cls: "inside" as const });
  const outside = (m: number) => ({ at: at(m), cls: "outside" as const });

  it("going out starts the grace; still out after 5 min ⇒ ZONE_EXIT dated when they went out", () => {
    const a = applyPoints(initialPresence(), [inside(0), outside(1), outside(3)], {
      graceMs: GRACE,
    });
    expect(a.state.zone).toBe("outside");
    expect(a.events).toEqual([]);
    const b = applyPoints(a.state, [outside(6)], { graceMs: GRACE });
    expect(b.state.zone).toBe("left");
    expect(b.events).toEqual([{ type: "ZONE_EXIT", at: at(1) }]);
  });

  it("coming back inside the grace is not an exit; coming back after it is a ZONE_RETURN", () => {
    const quick = applyPoints(initialPresence(), [inside(0), outside(1), inside(4)], {
      graceMs: GRACE,
    });
    expect(quick.events).toEqual([]);
    expect(quick.state).toMatchObject({ zone: "inside", outsideSince: null });
    const long = applyPoints(initialPresence(), [outside(0), outside(7), inside(12)], {
      graceMs: GRACE,
    });
    expect(long.events.map((e) => e.type)).toEqual(["ZONE_EXIT", "ZONE_RETURN"]);
    expect(long.events[1]!.at).toEqual(at(12));
  });

  it("weak fixes don't end a trip out; old points never rewind the state", () => {
    const s = applyPoints(initialPresence(), [outside(0), { at: at(2), cls: "unsure" }], {
      graceMs: GRACE,
    });
    expect(s.state.zone).toBe("outside");
    const later = applyPoints(s.state, [inside(1)], { graceMs: GRACE });
    expect(later.state.zone).toBe("outside");
    expect(later.state.lastPingAt).toEqual(at(2));
  });

  it("the sweep ends the grace without new points, and finds silence (tracking lost)", () => {
    const out: PresenceState = {
      ...initialPresence(),
      zone: "outside",
      outsideSince: at(1),
      lastPingAt: at(1),
    };
    const opts = { graceMs: GRACE, lostMs: LOST, since: at(0) };
    expect(applyClock(out, at(5.5), opts).events).toEqual([]);
    const r = applyClock(out, at(6), opts);
    expect(r.state.zone).toBe("left");
    expect(r.events).toEqual([{ type: "ZONE_EXIT", at: at(1) }]);
    const lost = applyClock(r.state, at(11), opts);
    expect(lost.state.tracking).toBe("lost");
    expect(lost.events).toEqual([{ type: "TRACKING_LOST", at: at(11) }]);
    // Lost only once.
    expect(applyClock(lost.state, at(30), opts).events).toEqual([]);
  });

  it("no point at all after clock-in counts the silence from the clock-in", () => {
    const opts = { graceMs: GRACE, lostMs: LOST, since: at(0) };
    expect(applyClock(initialPresence(), at(9), opts).events).toEqual([]);
    expect(applyClock(initialPresence(), at(10), opts).events.map((e) => e.type)).toEqual([
      "TRACKING_LOST",
    ]);
  });

  it("a point after silence resumes tracking first", () => {
    const lost: PresenceState = {
      ...initialPresence(),
      zone: "inside",
      lastPingAt: at(0),
      tracking: "lost",
    };
    const r = applyPoints(lost, [inside(20)], { graceMs: GRACE });
    expect(r.events).toEqual([{ type: "TRACKING_RESUMED", at: at(20) }]);
    expect(r.state.tracking).toBe("ok");
  });

  it("the next look is the earlier of grace end and silence limit", () => {
    const opts = { graceMs: GRACE, lostMs: LOST, since: at(0) };
    expect(nextPresenceCheck({ ...initialPresence(), lastPingAt: at(2) }, opts)).toEqual(at(12));
    expect(
      nextPresenceCheck(
        { zone: "outside", outsideSince: at(3), lastPingAt: at(3), tracking: "ok" },
        opts,
      ),
    ).toEqual(at(8));
    expect(
      nextPresenceCheck(
        { zone: "left", outsideSince: at(3), lastPingAt: at(3), tracking: "lost" },
        opts,
      ),
    ).toBeNull();
  });
});

describe("random presence checks", () => {
  it("one per part of the shift, never in the first or last half hour", () => {
    const start = at(0);
    const end = at(12 * 60);
    for (const r of [0, 0.5, 0.999]) {
      const plan = planPresenceChecks(start, end, 3, () => r);
      expect(plan).toHaveLength(3);
      for (const t of plan) {
        expect(t.getTime()).toBeGreaterThanOrEqual(at(30).getTime());
        expect(t.getTime()).toBeLessThan(at(12 * 60 - 30).getTime());
      }
      expect([...plan].sort((a, b) => a.getTime() - b.getTime())).toEqual(plan);
    }
    expect(planPresenceChecks(at(0), at(50), 2, () => 0.5)).toEqual([]);
  });
  it("the guard gets the answer time from when the phone hears (next upload + 1 min slack)", () => {
    expect(presenceDueBy(at(0), 120, 3)).toEqual(at(6));
  });
});

describe("map pin colours (spec §12.2)", () => {
  const base: PinInput = {
    now: at(60),
    startAt: at(0),
    endAt: at(720),
    clockedInAt: at(-5),
    clockedOutAt: null,
    zone: "inside",
    tracking: "ok",
    accuracyM: 12,
    accuracyThresholdM: 50,
    sosAt: null,
  };
  const pin = (over: Partial<PinInput>) => livePin({ ...base, ...over });
  it("covers every colour with its reason", () => {
    expect(pin({})).toEqual({ status: "ok", reason: "on_site" });
    expect(pin({ zone: "unknown" })).toEqual({ status: "ok", reason: "on_site" });
    expect(pin({ zone: "outside" })).toEqual({ status: "warn", reason: "outside" });
    expect(pin({ accuracyM: 80 })).toEqual({ status: "warn", reason: "low_accuracy" });
    expect(pin({ tracking: "lost" })).toEqual({ status: "warn", reason: "tracking_lost" });
    expect(pin({ zone: "left", tracking: "lost" })).toEqual({
      status: "danger",
      reason: "left_site",
    });
    expect(pin({ sosAt: at(30) })).toEqual({ status: "danger", reason: "sos" });
    expect(pin({ sosAt: at(-1) })).toEqual({ status: "ok", reason: "on_site" }); // SOS over an hour ago
    expect(pin({ clockedInAt: null, now: at(-31) })).toEqual({
      status: "idle",
      reason: "off_duty",
    });
    expect(pin({ clockedInAt: null, now: at(-30) })).toEqual({
      status: "warn",
      reason: "starting",
    });
    expect(pin({ clockedInAt: null, now: at(9) })).toEqual({ status: "warn", reason: "starting" });
    expect(pin({ clockedInAt: null, now: at(10) })).toEqual({ status: "danger", reason: "late" });
    expect(pin({ clockedInAt: null, now: at(720) })).toEqual({
      status: "idle",
      reason: "off_duty",
    });
    expect(pin({ clockedOutAt: at(700) })).toEqual({ status: "idle", reason: "off_duty" });
  });
});

describe("what the phone records and sends", () => {
  it("keeps a point when the guard moved more than the GPS error, or every 2.5 min standing still", () => {
    const prev = { lat: 8.48, lon: -13.23, elapsedMs: 0 };
    const near = { lat: 8.48005, lon: -13.23, elapsedMs: 30_000, accuracyM: 10 }; // ~5.5 m
    const far = { lat: 8.4805, lon: -13.23, elapsedMs: 30_000, accuracyM: 10 }; // ~55 m
    expect(keepPoint(null, near)).toBe(true);
    expect(keepPoint(prev, near)).toBe(false);
    expect(keepPoint(prev, far)).toBe(true);
    expect(keepPoint(prev, { ...far, accuracyM: 80 })).toBe(false); // movement within the error
    expect(keepPoint(prev, { ...near, elapsedMs: 150_000 })).toBe(true);
    expect(distanceM([-13.23, 8.48], [-13.23, 8.4805])).toBeCloseTo(55.3, 0);
  });

  it("a batch holds 1–100 points of one switch-on", () => {
    const point = {
      elapsedMs: 1,
      lat: 8.48,
      lon: -13.23,
      accuracyM: 5,
      speed: null,
      battery: 80,
      mocked: false,
    };
    const batch = {
      v: 1,
      id: "0193a1b2-0000-7000-8000-000000000001",
      deviceId: "0193a1b2-0000-7000-8000-000000000002",
      assignmentId: "0193a1b2-0000-7000-8000-000000000003",
      bootId: "b1",
      clock: { bootId: "b1", elapsedMs: 10 },
      points: [point],
      appVersion: "1.0.0",
    };
    expect(PingBatchPayload.safeParse(batch).success).toBe(true);
    expect(PingBatchPayload.safeParse({ ...batch, points: [] }).success).toBe(false);
    expect(PingBatchPayload.safeParse({ ...batch, points: Array(101).fill(point) }).success).toBe(
      false,
    );
    expect(PingBatchPayload.safeParse({ ...batch, points: [{ ...point, lat: 91 }] }).success).toBe(
      false,
    );
  });

  it("a presence-check answer must say which check it answers", () => {
    const ev = {
      v: 1,
      id: "0193a1b2-0000-7000-8000-000000000010",
      type: "PRESENCE_CHECK",
      deviceId: "0193a1b2-0000-7000-8000-000000000002",
      assignmentId: "0193a1b2-0000-7000-8000-000000000003",
      clientTime: "2026-12-06T10:00:00.000Z",
      clock: { bootId: "b1", elapsedMs: 10 },
      location: null,
      selfie: null,
      offline: false,
      appVersion: "1.0.0",
    };
    expect(GuardEventPayload.safeParse(ev).success).toBe(false);
    expect(
      GuardEventPayload.safeParse({
        ...ev,
        presence: { checkId: "0193a1b2-0000-7000-8000-000000000011" },
      }).success,
    ).toBe(true);
    expect(
      GuardEventPayload.safeParse({
        ...ev,
        type: "SOS",
        presence: { checkId: "0193a1b2-0000-7000-8000-000000000011" },
      }).success,
    ).toBe(false);
  });
});
