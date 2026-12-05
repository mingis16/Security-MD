import { describe, expect, it, jest } from "@jest/globals";
import { fireEvent, render, screen } from "@testing-library/react-native";
import { useState } from "react";
import type { ClockBatchRequest, ClockBatchResponse, GuardShiftCard } from "@guardops/shared";
import "../src/i18n";
import { PinPad } from "../src/components/pin-pad";
import { displayNow, loadAnchor } from "../src/lib/clock";
import { buildSignedEvent } from "../src/lib/events";
import { formatDistance, formatDuration } from "../src/lib/format";
import { challengeMet, checkStraight, pickChallenge } from "../src/lib/liveness";
import { isClockedIn } from "../src/lib/local-clock";
import { memoryStores, type OutboxItem } from "../src/lib/outbox";
import { SyncEngine, type SyncDeps } from "../src/lib/sync";

const face = (o: Partial<{ yaw: number; smiling: number; width: number }> = {}) => ({
  yaw: 0,
  roll: 0,
  leftEyeOpen: 0.9,
  rightEyeOpen: 0.9,
  smiling: 0.1,
  width: 0.4,
  ...o,
});

function item(
  id: string,
  createdAt: number,
  photo = false,
): Omit<OutboxItem, "attempts" | "photoUploaded"> {
  return {
    id,
    payload: `{"id":"${id}"}`,
    signature: "sig",
    photoId: photo ? `p-${id}` : null,
    photoUri: photo ? `file:///p-${id}.jpg` : null,
    sha256: photo ? "a".repeat(64) : null,
    createdAt,
  };
}

function engine(over: Partial<SyncDeps> = {}) {
  const { outbox, kv } = memoryStores();
  const calls: string[] = [];
  const timers: number[] = [];
  const posted: ClockBatchRequest[] = [];
  const deps: SyncDeps = {
    outbox,
    kv,
    clock: () => ({ bootId: "bc:7", elapsedMs: 1_000_000 }),
    isOnline: async () => true,
    uploadPhoto: async (i) => {
      calls.push(`photo:${i.id}`);
      return "ok";
    },
    postBatch: async (body): Promise<ClockBatchResponse> => {
      calls.push(`batch:${body.events.length}`);
      posted.push(body);
      return {
        serverTime: "2026-12-05T08:00:00.000Z",
        results: body.events.map((e, i) => ({
          id: JSON.parse(e.payload).id,
          status: i === 0 ? "accepted" : "duplicate",
          reasons: [],
          trustedTime: null,
        })),
      };
    },
    deletePhoto: (uri) => calls.push(`delete:${uri}`),
    onChange: () => undefined,
    setTimer: (_fn, ms) => timers.push(ms),
    clearTimer: () => undefined,
    ...over,
  };
  return { sync: new SyncEngine(deps), outbox, kv, calls, timers, posted };
}

describe("offline queue + sync (spec §12.1)", () => {
  it("sends selfies first, then the events oldest-first, and empties the queue", async () => {
    const e = engine();
    await e.outbox.add(item("b", 2, true));
    await e.outbox.add(item("a", 1));
    await e.sync.run();
    expect(e.calls).toEqual(["photo:b", "batch:2", "delete:file:///p-b.jpg"]);
    expect(e.posted[0]!.events.map((x) => JSON.parse(x.payload).id)).toEqual(["a", "b"]);
    expect(e.posted[0]!.clock).toEqual({ bootId: "bc:7", elapsedMs: 1_000_000 });
    expect(await e.outbox.count()).toBe(0);
    expect(e.sync.results.get("a")?.status).toBe("accepted");
    // The time anchor from this sync is remembered for the screen's clock.
    expect(await loadAnchor(e.kv)).toEqual({
      serverTime: Date.parse("2026-12-05T08:00:00.000Z"),
      bootId: "bc:7",
      elapsedMs: 1_000_000,
    });
  });

  it("keeps everything when offline and retries later", async () => {
    const e = engine({ isOnline: async () => false });
    await e.outbox.add(item("a", 1));
    await e.sync.run();
    expect(await e.outbox.count()).toBe(1);
    expect(e.timers).toEqual([5000]);
  });

  it("backs off 5 s, 10 s, 20 s… when the server can't be reached, and never loses an event", async () => {
    const e = engine({
      postBatch: async () => {
        throw new TypeError("Network request failed");
      },
    });
    await e.outbox.add(item("a", 1));
    await e.sync.run();
    await e.sync.run();
    await e.sync.run();
    expect(e.timers).toEqual([5000, 10000, 20000]);
    expect(e.outbox.items[0]!.attempts).toBe(3);
  });

  it("a selfie uploaded once is not uploaded again on retry", async () => {
    let fail = true;
    const e = engine({
      postBatch: async (body) => {
        if (fail) {
          fail = false;
          throw new TypeError("offline");
        }
        return {
          serverTime: new Date().toISOString(),
          results: body.events.map(() => ({
            id: null,
            status: "accepted",
            reasons: [],
            trustedTime: null,
          })),
        };
      },
    });
    await e.outbox.add(item("a", 1, true));
    await e.sync.run();
    await e.sync.run();
    expect(e.calls.filter((c) => c.startsWith("photo:"))).toEqual(["photo:a"]);
    expect(await e.outbox.count()).toBe(0);
  });
});

describe("signing", () => {
  it("signs exactly the JSON string that is sent", async () => {
    const sign = jest.fn(async (s: string) => `sig(${s.length})`);
    const r = await buildSignedEvent(
      { sign },
      {
        id: "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
        type: "CLOCK_IN",
        deviceId: "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c",
        assignmentId: null,
        clock: { bootId: "bc:1", elapsedMs: 5 },
        location: null,
        selfie: null,
        offline: true,
        appVersion: "1.0.0",
        phoneNow: new Date("2026-12-05T08:00:00Z"),
      },
    );
    expect(sign).toHaveBeenCalledWith(r.payload);
    expect(JSON.parse(r.payload)).toEqual(r.body);
    expect(r.body.clientTime).toBe("2026-12-05T08:00:00.000Z");
  });
});

describe("liveness checks (spec §9.4)", () => {
  it("wants one face, close enough, looking straight", () => {
    expect(checkStraight([])).toBe("no_face");
    expect(checkStraight([face(), face()])).toBe("many_faces");
    expect(checkStraight([face({ width: 0.1 })])).toBe("too_far");
    expect(checkStraight([face({ yaw: 30 })])).toBe("not_straight");
    expect(checkStraight([face()])).toBe("ok");
  });

  it("sees the challenge", () => {
    expect(challengeMet("turn_left", [face({ yaw: 25 })])).toBe(true);
    expect(challengeMet("turn_right", [face({ yaw: -22 })])).toBe(true);
    expect(challengeMet("turn_left", [face({ yaw: 8 })])).toBe(false);
    expect(challengeMet("smile", [face({ smiling: 0.9 })])).toBe(true);
    expect(challengeMet("smile", [face({ smiling: 0.9 }), face()])).toBe(false);
  });

  it("never asks iPhones to smile (no smile data there)", () => {
    for (const r of [0, 0.5, 0.99]) expect(pickChallenge("ios", () => r)).not.toBe("smile");
    expect(pickChallenge("android", () => 0.99)).toBe("smile");
  });
});

describe("button state and clock", () => {
  const card = {
    status: "scheduled",
    clockedInAt: null,
    clockedOutAt: null,
  } as unknown as GuardShiftCard;
  it("an offline clock-in shows CLOCK OUT before the server knows", () => {
    expect(isClockedIn(card, null)).toBe(false);
    expect(isClockedIn(card, "in")).toBe(true);
    expect(isClockedIn({ ...card, status: "on_duty" }, null)).toBe(true);
    expect(isClockedIn({ ...card, status: "on_duty" }, "out")).toBe(false);
  });

  it("shows server time while the phone hasn't restarted", () => {
    const a = { serverTime: 1_000_000, bootId: "bc:1", elapsedMs: 50_000 };
    expect(displayNow(a, { bootId: "bc:1", elapsedMs: 60_000 }, 0)).toBe(1_010_000);
    expect(displayNow(a, { bootId: "bc:2", elapsedMs: 60_000 }, 42)).toBe(42);
  });

  it("formats short numbers", () => {
    expect(formatDuration(125 * 60_000)).toBe("2 h 05 min");
    expect(formatDistance(423)).toBe("420 m");
    expect(formatDistance(1234)).toBe("1.2 km");
  });
});

describe("PIN keypad", () => {
  function Harness() {
    const [v, setV] = useState("");
    return <PinPad value={v} length={4} onChange={setV} />;
  }

  it("types up to the length and deletes", async () => {
    await render(<Harness />);
    for (const k of ["1", "2", "3", "4", "5"])
      await fireEvent.press(screen.getByTestId(`key-${k}`));
    expect(screen.getByLabelText("4 / 4")).toBeTruthy();
    await fireEvent.press(screen.getByTestId("key-del"));
    expect(screen.getByLabelText("3 / 4")).toBeTruthy();
  });
});
