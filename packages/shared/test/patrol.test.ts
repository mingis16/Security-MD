import { describe, expect, it } from "vitest";
import {
  bitsToSlots,
  completionPercent,
  completionStatus,
  countingRange,
  GuardEventPayload,
  issuesToMask,
  maskToIssues,
  missedStreak,
  newlyMissed,
  PATROL_MAX_SLOTS,
  patrolTimeline,
  patrolVerdictFor,
  slotAt,
  slotCount,
  slotsToBits,
  slotWindow,
  type SlotConfig,
} from "../src";

const at = (hhmm: string) => new Date(`2026-12-05T${hhmm}:00Z`);
const day: SlotConfig = {
  startAt: at("06:00"),
  endAt: at("18:00"),
  intervalMinutes: 30,
  earlyWindowMinutes: 5,
  graceMinutes: 10,
};

describe("patrol slots (spec §10.2)", () => {
  it("a 12-hour shift at 30 minutes has 23 slots; the first is due 30 minutes in", () => {
    expect(slotCount(day)).toBe(23);
    expect(slotWindow(day, 1).due).toEqual(at("06:30"));
    expect(slotWindow(day, 23).due).toEqual(at("17:30"));
    expect(slotCount({ ...day, intervalMinutes: 45 })).toBe(15);
  });

  it("never more than 128 slots (the bitmap width)", () => {
    expect(
      slotCount({
        ...day,
        endAt: new Date(day.startAt.getTime() + 40 * 3600_000),
        intervalMinutes: 15,
      }),
    ).toBe(PATROL_MAX_SLOTS);
  });

  it("on time from 5 min early to 10 min late, late until the next window opens", () => {
    expect(slotAt(day, at("06:24"))).toBeNull(); // too early
    expect(slotAt(day, at("06:25"))).toEqual({ slot: 1, status: "ON_TIME" });
    expect(slotAt(day, at("06:40"))).toEqual({ slot: 1, status: "ON_TIME" });
    expect(slotAt(day, new Date(at("06:40").getTime() + 1000))).toEqual({
      slot: 1,
      status: "LATE",
    });
    expect(slotAt(day, new Date(at("06:55").getTime() - 1))).toEqual({ slot: 1, status: "LATE" });
    expect(slotAt(day, at("06:55"))).toEqual({ slot: 2, status: "ON_TIME" });
  });

  it("no slot before the first window or after the shift", () => {
    expect(slotAt(day, at("06:10"))).toBeNull();
    expect(slotAt(day, at("17:55"))).toBeNull(); // slot 24 would be due at 18:00 = end
    expect(slotAt(day, at("19:00"))).toBeNull();
  });

  it("slots due before the clock-in don't count; nor after an early clock-out", () => {
    expect(countingRange(day, at("06:00"), null)).toEqual({ first: 1, last: 23 });
    expect(countingRange(day, at("07:10"), null)).toEqual({ first: 3, last: 23 });
    expect(countingRange(day, at("07:10"), at("12:15"))).toEqual({ first: 3, last: 12 });
    const none = countingRange(day, null, null);
    expect(none.first > none.last).toBe(true);
  });

  it("bitmaps round-trip (bit k−1 = slot k)", () => {
    const bits = slotsToBits([1, 5, 128]);
    expect(bits).toHaveLength(128);
    expect(bits[0]).toBe("1");
    expect(bitsToSlots(bits)).toEqual([1, 5, 128]);
  });

  it("the worker marks only closed, counted, undone slots as missed, and knows when to look next", () => {
    const s = { first: 1, last: 23, completed: slotsToBits([1]), missed: slotsToBits([]) };
    const r = newlyMissed(day, s, at("07:56"));
    expect(r.missed).toEqual([2, 3]); // slot 3 closed at 07:55
    expect(r.nextCheckAt).toEqual(at("08:25")); // slot 4 closes then
    const again = newlyMissed(day, { ...s, missed: slotsToBits([2, 3]) }, at("07:56"));
    expect(again.missed).toEqual([]);
    const ended = newlyMissed(day, { ...s, last: 3, missed: slotsToBits([2, 3]) }, at("09:00"));
    expect(ended.nextCheckAt).toBeNull();
  });

  it("counts missed patrols in a row (for the alert after N)", () => {
    expect(missedStreak(slotsToBits([2, 3, 4]), 4)).toBe(3);
    expect(missedStreak(slotsToBits([2, 4]), 4)).toBe(1);
    expect(missedStreak(slotsToBits([]), 4)).toBe(0);
  });

  it("timeline dots from one row", () => {
    const dots = patrolTimeline(
      day,
      {
        first: 2,
        last: 23,
        completed: slotsToBits([2, 3]),
        late: slotsToBits([3]),
        missed: slotsToBits([4]),
      },
      at("08:56"),
    );
    // slot 5 (due 08:30) closed at 08:55 ⇒ missed; slot 6's window opened at 08:55 ⇒ due now.
    expect(dots.slice(0, 7).map((d) => d.status)).toEqual([
      "NOT_COUNTED",
      "ON_TIME",
      "LATE",
      "MISSED",
      "MISSED",
      "DUE",
      "UPCOMING",
    ]);
  });

  it("completion % and its colour (≥ 90 green, 70–89 amber, < 70 red)", () => {
    expect(completionPercent(14, 16)).toBe(88);
    expect(completionStatus(88)).toBe("warn");
    expect(completionStatus(90)).toBe("ok");
    expect(completionStatus(69)).toBe("danger");
    expect(completionPercent(0, 0)).toBeNull();
    expect(completionStatus(null)).toBe("idle");
  });
});

describe("quick-report chips", () => {
  it("are stored as a 2-byte bitmask", () => {
    const m = issuesToMask(["door", "fire"]);
    expect(m).toBe(0b10010);
    expect(maskToIssues(m)).toEqual(["door", "fire"]);
    expect(maskToIssues(0)).toEqual([]);
  });
});

describe("patrol verdicts (spec §10.4)", () => {
  it("a tick only works inside the site and inside an open slot", () => {
    expect(patrolVerdictFor([]).decision).toBe("accepted");
    for (const r of [
      "OUTSIDE_BOUNDARY",
      "POOR_ACCURACY",
      "NO_LOCATION",
      "OUTSIDE_SLOT",
      "NOT_ON_DUTY",
      "CHECKPOINTS_INCOMPLETE",
      "MOCK_LOCATION",
      "BAD_SIGNATURE",
    ] as const)
      expect(patrolVerdictFor([r]).decision, r).toBe("rejected");
  });

  it("an unchecked time or little movement is counted but flagged", () => {
    expect(patrolVerdictFor(["TIME_UNVERIFIED"]).decision).toBe("flagged");
    expect(patrolVerdictFor(["LOW_MOVEMENT"]).decision).toBe("flagged");
  });
});

describe("PATROL events", () => {
  const base = {
    v: 1,
    id: "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
    type: "PATROL",
    deviceId: "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c",
    assignmentId: "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5d",
    clientTime: "2026-12-05T06:30:00.000Z",
    clock: { bootId: "b1", elapsedMs: 1 },
    location: null,
    selfie: null,
    offline: false,
    appVersion: "1.0.0",
  };

  it("carry the quick report; defaults fill in", () => {
    const e = GuardEventPayload.parse({
      ...base,
      patrol: { slotHint: 1, issues: ["light"], note: "  Bulb out at gate 2 " },
    });
    expect(e.patrol).toMatchObject({
      issues: ["light"],
      note: "Bulb out at gate 2",
      checkpoints: [],
      photo: null,
      voice: null,
    });
  });

  it("refuse notes over 280 characters and unknown chips", () => {
    expect(
      GuardEventPayload.safeParse({ ...base, patrol: { slotHint: 1, note: "x".repeat(281) } })
        .success,
    ).toBe(false);
    expect(
      GuardEventPayload.safeParse({ ...base, patrol: { slotHint: 1, issues: ["ghost"] } }).success,
    ).toBe(false);
  });
});
