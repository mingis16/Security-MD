import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { render, screen } from "@testing-library/react-native";
import {
  circlePolygon,
  GuardEventPayload,
  PingBatchPayload,
  type PingBatchRequest,
  type PingBatchResponse,
} from "@guardops/shared";
import "../src/i18n";
import en from "../messages/en.json";
import fr from "../messages/fr.json";
import kri from "../messages/kri.json";
import BatteryGuideScreen from "../app/battery-guide";
import { BATTERY_BRANDS, batteryBrand } from "../src/lib/battery";
import { buildSignedEvent } from "../src/lib/events";
import { memoryStores } from "../src/lib/outbox";
import { memoryPingQueue } from "../src/lib/ping-queue";
import { type Fix, type TrackContext, TrackingEngine } from "../src/lib/tracking";

jest.mock("expo-device", () => ({ manufacturer: "TECNO", brand: "TECNO" }));
jest.mock("expo-router", () => ({ router: { replace: jest.fn(), push: jest.fn() } }));

const SITE: [number, number] = [-13.2317, 8.4657];
/** ~600 m east: outside the 80 m circle + 100 m buffer. */
const OUT: [number, number] = [SITE[0] + 0.00545, SITE[1]];
const A = "2b5a6f4e-8c1d-4f3e-9a2b-7c6d5e4f3a2b";
const DEVICE = "1b5a6f4e-8c1d-4f3e-9a2b-7c6d5e4f3a2b";

class FakeServer {
  calls: PingBatchPayload[] = [];
  answer: () => PingBatchResponse | Promise<PingBatchResponse> = () => this.ok();
  ok(over: Partial<PingBatchResponse> = {}): PingBatchResponse {
    return {
      status: "accepted",
      accepted: 1,
      serverTime: new Date().toISOString(),
      uploadEverySeconds: 120,
      presenceCheck: null,
      ...over,
    };
  }
  async post(body: PingBatchRequest): Promise<PingBatchResponse> {
    expect(body.signature).toBe(`sig:${body.payload.length}`);
    this.calls.push(PingBatchPayload.parse(JSON.parse(body.payload)));
    return this.answer();
  }
}

function setup(over: Partial<TrackContext> = {}) {
  const queue = memoryPingQueue();
  const { kv } = memoryStores();
  const server = new FakeServer();
  const clock = { wall: Date.parse("2026-12-06T08:00:00Z"), elapsed: 10_000_000, boot: "boot-1" };
  const warnings: boolean[] = [];
  const checks: unknown[] = [];
  let stopped = 0;
  let online = true;
  let n = 0;
  const engine = new TrackingEngine({
    queue,
    kv,
    elapsed: () => clock.elapsed,
    bootId: () => clock.boot,
    now: () => clock.wall,
    uuid: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
    appVersion: "1.1.0",
    deviceId: async () => DEVICE,
    sign: async (d) => `sig:${d.length}`,
    post: (b) => server.post(b),
    isOnline: async () => online,
    battery: async () => 64,
    warnOutside: async (_c, on) => {
      warnings.push(on);
    },
    stopService: async () => {
      stopped++;
    },
    presenceCheck: async (c) => {
      checks.push(c);
    },
    isPermanentError: (e) => (e as { status?: number }).status === 403,
  });
  const ctx: TrackContext = {
    assignmentId: A,
    siteName: "Wharf Gate",
    boundary: circlePolygon(SITE, 80),
    bufferM: 100,
    uploadEverySeconds: 120,
    warnOutside: true,
    graceMinutes: 5,
    endAt: clock.wall + 8 * 3600_000,
    ...over,
  };
  /** Moves both clocks on. */
  const wait = (ms: number) => {
    clock.wall += ms;
    clock.elapsed += ms;
  };
  const fix = (where: [number, number], over: Partial<Fix> = {}): Fix => ({
    lat: where[1],
    lon: where[0],
    accuracyM: 10,
    speed: 0.5,
    timestamp: clock.wall,
    mocked: false,
    ...over,
  });
  return {
    queue,
    kv,
    server,
    clock,
    engine,
    ctx,
    wait,
    fix,
    warnings,
    checks,
    stopped: () => stopped,
    setOnline: (v: boolean) => (online = v),
  };
}

describe("recording during a shift (spec §9.7)", () => {
  it("keeps only fixes that say something new: moved, or a 2½-minute heartbeat", async () => {
    const t = setup();
    await t.engine.setContext(t.ctx);
    t.setOnline(false);
    await t.engine.record([t.fix(SITE)]);
    t.wait(30_000);
    await t.engine.record([t.fix([SITE[0] + 0.00005, SITE[1]])]); // ~5 m: GPS noise
    t.wait(30_000);
    await t.engine.record([t.fix([SITE[0] + 0.0004, SITE[1]])]); // ~44 m: moved
    t.wait(150_000);
    await t.engine.record([t.fix([SITE[0] + 0.0004, SITE[1]])]); // still: heartbeat
    expect(t.queue.rows).toHaveLength(3);
    expect(t.queue.rows[0]).toMatchObject({ assignmentId: A, bootId: "boot-1", battery: 64 });
    // A fix taken 20 s before it reached us is dated 20 s earlier on the monotonic clock.
    t.wait(200_000);
    await t.engine.record([t.fix(SITE, { timestamp: t.clock.wall - 20_000 })]);
    expect(t.queue.rows.at(-1)!.elapsedMs).toBe(t.clock.elapsed - 20_000);
    // An older fix arriving late decides nothing.
    await t.engine.record([t.fix(OUT, { timestamp: t.clock.wall - 100_000 })]);
    expect(t.queue.rows).toHaveLength(4);
  });

  it("after a restart (new switch-on) points are kept again", async () => {
    const t = setup();
    await t.engine.setContext(t.ctx);
    t.setOnline(false);
    await t.engine.record([t.fix(SITE)]);
    t.clock.boot = "boot-2";
    t.clock.elapsed = 60_000; // the monotonic clock starts again from zero
    t.clock.wall += 120_000;
    await t.engine.record([t.fix(SITE)]);
    expect(t.queue.rows.map((r) => r.bootId)).toEqual(["boot-1", "boot-2"]);
  });

  it("stepping outside: warns the guard once and sends at once; coming back clears the warning", async () => {
    const t = setup();
    await t.engine.setContext(t.ctx);
    await t.engine.record([t.fix(SITE)]); // first fix: sent (nothing sent yet)
    expect(t.server.calls).toHaveLength(1);
    t.wait(30_000);
    await t.engine.record([t.fix(OUT)]);
    expect(t.warnings).toEqual([true]);
    expect(t.server.calls).toHaveLength(2); // not waiting for the 2-minute upload
    t.wait(30_000);
    await t.engine.record([t.fix([OUT[0] + 0.0005, OUT[1]])]); // still outside, moved
    expect(t.warnings).toEqual([true]);
    expect(t.server.calls).toHaveLength(2); // waits for the next upload
    t.wait(30_000);
    await t.engine.record([t.fix(SITE)]);
    expect(t.warnings).toEqual([true, false]);
    expect(t.server.calls).toHaveLength(3);
  });

  it("no warning when the company turned it off; fake-GPS points never count as outside", async () => {
    const t = setup({ warnOutside: false });
    await t.engine.setContext(t.ctx);
    await t.engine.record([t.fix(SITE)]);
    t.wait(30_000);
    await t.engine.record([t.fix(OUT)]);
    expect(t.warnings).toEqual([]);
    const m = setup();
    await m.engine.setContext(m.ctx);
    await m.engine.record([m.fix(SITE)]);
    m.wait(30_000);
    await m.engine.record([m.fix(OUT, { mocked: true })]);
    expect(m.warnings).toEqual([]);
    expect(m.queue.rows.at(-1)?.mocked ?? m.server.calls.at(-1)?.points.at(-1)?.mocked).toBe(true);
  });

  it("an hour after the shift's end it stops by itself (location only during shifts)", async () => {
    const t = setup();
    await t.engine.setContext(t.ctx);
    t.wait(8 * 3600_000 + 61 * 60_000);
    await t.engine.record([t.fix(SITE)]);
    expect(t.stopped()).toBe(1);
    expect(await t.engine.context()).toBeNull();
    expect(t.queue.rows).toHaveLength(0);
  });

  it("nothing to track (clocked out): the service is stopped", async () => {
    const t = setup();
    await t.engine.record([t.fix(SITE)]);
    expect(t.stopped()).toBe(1);
    expect(t.queue.rows).toHaveLength(0);
  });
});

describe("sending batches", () => {
  async function filled(t: ReturnType<typeof setup>, count: number) {
    for (let i = 0; i < count; i++)
      await t.queue.add({
        assignmentId: A,
        bootId: "boot-1",
        elapsedMs: 1000 + i * 1000,
        lat: SITE[1],
        lon: SITE[0] + i * 0.001,
        accuracyM: 8,
        speed: null,
        battery: 70,
        mocked: false,
        createdAt: t.clock.wall,
      });
  }

  it("signed batches of at most 100 points from one switch-on; accepted ones are deleted", async () => {
    const t = setup();
    await t.engine.setContext(t.ctx);
    await filled(t, 150);
    expect(await t.engine.flush()).toBe("sent");
    expect(t.server.calls.map((c) => c.points.length)).toEqual([100, 50]);
    expect(t.server.calls[0]).toMatchObject({
      deviceId: DEVICE,
      assignmentId: A,
      bootId: "boot-1",
    });
    expect(t.server.calls[0]!.clock).toEqual({ bootId: "boot-1", elapsedMs: t.clock.elapsed });
    expect(t.queue.rows).toHaveLength(0);
  });

  it("a batch that failed is sent again with the SAME id (the server stores it once)", async () => {
    const t = setup();
    await t.engine.setContext(t.ctx);
    await filled(t, 3);
    t.server.answer = () => {
      throw new TypeError("Network request failed");
    };
    expect(await t.engine.flush()).toBe("error");
    expect(t.queue.rows).toHaveLength(3);
    t.server.answer = () => t.server.ok({ status: "duplicate" });
    expect(await t.engine.flush()).toBe("sent");
    expect(t.server.calls.map((c) => c.id)).toEqual([t.server.calls[0]!.id, t.server.calls[0]!.id]);
    expect(t.queue.rows).toHaveLength(0);
  });

  it("no signal: nothing is sent and nothing is lost", async () => {
    const t = setup();
    await t.engine.setContext(t.ctx);
    await filled(t, 2);
    t.setOnline(false);
    expect(await t.engine.flush()).toBe("offline");
    expect(t.server.calls).toHaveLength(0);
    expect(t.queue.rows).toHaveLength(2);
  });

  it("'stopped' (clocked out / tracking off): deletes the shift's points and stops", async () => {
    const t = setup();
    await t.engine.setContext(t.ctx);
    await filled(t, 120);
    t.server.answer = () => t.server.ok({ status: "stopped", accepted: 0 });
    expect(await t.engine.flush()).toBe("stopped");
    expect(t.queue.rows).toHaveLength(0);
    expect(t.stopped()).toBe(1);
    expect(await t.engine.context()).toBeNull();
  });

  it("a batch refused for good (403) is dropped so it never blocks the rest", async () => {
    const t = setup();
    await t.engine.setContext(t.ctx);
    await filled(t, 101);
    let first = true;
    t.server.answer = () => {
      if (first) {
        first = false;
        throw Object.assign(new Error("forbidden"), { status: 403 });
      }
      return t.server.ok();
    };
    expect(await t.engine.flush()).toBe("sent");
    expect(t.queue.rows).toHaveLength(0);
  });

  it("passes on the server's presence check and new upload interval", async () => {
    const t = setup();
    await t.engine.setContext(t.ctx);
    await filled(t, 1);
    const check = { id: "3b5a6f4e-8c1d-4f3e-9a2b-7c6d5e4f3a2b", dueBy: new Date().toISOString() };
    t.server.answer = () => t.server.ok({ presenceCheck: check, uploadEverySeconds: 300 });
    await t.engine.flush();
    expect(t.checks).toEqual([check]);
    expect((await t.engine.context())!.uploadEverySeconds).toBe(300);
  });
});

describe("presence check answer and battery guide", () => {
  it("the answer is a signed PRESENCE_CHECK event naming the check", async () => {
    const signed = await buildSignedEvent(
      { sign: async (d) => `sig:${d.length}` },
      {
        id: "0b5a6f4e-8c1d-4f3e-9a2b-7c6d5e4f3a2b",
        type: "PRESENCE_CHECK",
        deviceId: DEVICE,
        assignmentId: A,
        clock: { bootId: "b", elapsedMs: 5000 },
        location: null,
        selfie: {
          photoId: "4b5a6f4e-8c1d-4f3e-9a2b-7c6d5e4f3a2b",
          sha256: "a".repeat(64),
          challenge: "blink",
          passed: true,
        },
        presence: { checkId: "3b5a6f4e-8c1d-4f3e-9a2b-7c6d5e4f3a2b" },
        offline: false,
        appVersion: "1.1.0",
        phoneNow: new Date(),
      },
    );
    expect(GuardEventPayload.parse(JSON.parse(signed.payload)).presence).toEqual({
      checkId: "3b5a6f4e-8c1d-4f3e-9a2b-7c6d5e4f3a2b",
    });
  });

  it("picks the guide for the phone's maker", () => {
    expect(batteryBrand("TECNO MOBILE LIMITED", "TECNO")).toBe("tecno");
    expect(batteryBrand("INFINIX MOBILITY LIMITED", "Infinix")).toBe("infinix");
    expect(batteryBrand("itel", "itel")).toBe("itel");
    expect(batteryBrand("Xiaomi", "Redmi")).toBe("xiaomi");
    expect(batteryBrand("HONOR", "HONOR")).toBe("huawei");
    expect(batteryBrand("realme", "realme")).toBe("oppo");
    expect(batteryBrand("samsung", "samsung")).toBe("samsung");
    expect(batteryBrand("Nokia", null)).toBe("other");
  });

  it("shows this phone's steps", async () => {
    await render(<BatteryGuideScreen />);
    expect(screen.getByTestId("battery-steps")).toBeTruthy();
    expect(screen.getByText(en.battery.tecno[1]!)).toBeTruthy();
  });

  it("French and Krio have every tracking and battery text (same number of steps)", () => {
    for (const lang of [fr, kri]) {
      expect(Object.keys(lang.tracking).sort()).toEqual(Object.keys(en.tracking).sort());
      for (const b of BATTERY_BRANDS)
        expect((lang.battery as Record<string, unknown>)[b]).toHaveLength(en.battery[b].length);
      for (const k of ["title", "why", "openBattery", "openApp"] as const)
        expect(lang.battery[k]).toBeTruthy();
    }
  });
});

beforeEach(() => {
  jest.clearAllMocks();
});
