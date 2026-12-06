/**
 * The live pipeline without Docker: the 5-second per-guard throttle, which rooms an update goes to,
 * and what happens to stream entries that cannot be read.
 */
import { LIVE_EVENTS, PING_STREAM_GROUP, PING_STREAM_KEY } from "@guardops/shared";
import { describe, expect, it } from "vitest";
import type { Db } from "../src/client";
import {
  type LiveEmitter,
  LivePublisher,
  LiveThrottle,
  PING_DEAD_KEY,
  PingConsumer,
  type PipelineRedis,
} from "../src/jobs/live-pipeline";
import { MemoryDueIndex } from "../src/jobs/patrols";

const T = "11111111-1111-4111-8111-111111111111";
const pos = (lat: number, at: number) => ({
  lat,
  lon: -13.23,
  accuracyM: 10,
  at: new Date(at).toISOString(),
  battery: 80,
  speed: null,
});
const delta = (guardId: string, extra: object = {}) => ({
  tenantId: T,
  guardId,
  assignmentId: `a-${guardId}`,
  siteId: "s1",
  ...extra,
});

class FakeEmitter implements LiveEmitter {
  readonly sent: { rooms: string[]; event: string; data: unknown }[] = [];
  emit(rooms: string[], event: string, data: unknown) {
    this.sent.push({ rooms, event, data });
  }
}

/** Records every command; nothing else. */
function recorder() {
  const calls: unknown[][] = [];
  const rec =
    (name: string) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args]);
      return 1;
    };
  const redis = {
    eval: rec("eval"),
    xgroup: rec("xgroup"),
    xreadgroup: rec("xreadgroup"),
    xautoclaim: rec("xautoclaim"),
    xack: rec("xack"),
    xdel: rec("xdel"),
    xadd: rec("xadd"),
    pexpire: rec("pexpire"),
  } as unknown as PipelineRedis;
  return { calls, redis };
}

describe("live throttle (one map update per guard every 5 s)", () => {
  it("sends the first update, holds the next ones and sends the newest when the gap is over", () => {
    const t = new LiveThrottle(5000);
    expect(t.offer(delta("g1", { position: pos(1, 0), acceptedAt: "A" }), 0)).toHaveLength(1);
    expect(t.offer(delta("g1", { position: pos(2, 1000), acceptedAt: "B" }), 1000)).toEqual([]);
    expect(t.offer(delta("g1", { position: pos(3, 2000), acceptedAt: "C" }), 2000)).toEqual([]);
    expect(t.held).toBe(1);
    expect(t.flush(4999)).toEqual([]);
    const [d] = t.flush(5000);
    // Newest position; the oldest waiting acceptance time, so the measured delay is not flattered.
    expect(d).toMatchObject({ position: { lat: 3 }, acceptedAt: "B" });
    expect(t.held).toBe(0);
  });

  it("each guard has their own gap", () => {
    const t = new LiveThrottle(5000);
    expect(t.offer(delta("g1", { position: pos(1, 0) }), 0)).toHaveLength(1);
    expect(t.offer(delta("g2", { position: pos(1, 0) }), 100)).toHaveLength(1);
  });

  it("a change of state goes out at once, carrying any held position with it", () => {
    const t = new LiveThrottle(5000);
    t.offer(delta("g1", { position: pos(1, 0) }), 0);
    t.offer(delta("g1", { position: pos(2, 1000) }), 1000);
    const out = t.offer(delta("g1", { zone: "left" }), 1500);
    expect(out).toEqual([expect.objectContaining({ zone: "left", position: pos(2, 1000) })]);
    expect(t.held).toBe(0);
    expect(t.offer(delta("g1", { sosAt: "x" }), 1600)).toHaveLength(1);
    expect(t.offer(delta("g1", { clockedOutAt: "x" }), 1700)).toHaveLength(1);
  });

  it("a held update for an earlier shift is replaced, not mixed, by a new shift's", () => {
    const t = new LiveThrottle(5000);
    t.offer(delta("g1", { position: pos(1, 0) }), 0);
    t.offer(delta("g1", { position: pos(2, 1000), zoneHint: 1 }), 1000);
    const [d] = t.offer(
      { ...delta("g1", { position: pos(3, 2000) }), assignmentId: "a-new" },
      6000,
    );
    expect(d).toMatchObject({ assignmentId: "a-new", position: { lat: 3 } });
    expect(d).not.toHaveProperty("zoneHint");
  });
});

describe("live publisher", () => {
  it("sends each site's updates to the company room and that site's room, without the tenant id", async () => {
    const em = new FakeEmitter();
    const { redis } = recorder();
    const pub = new LivePublisher(redis, em, null);
    await pub.publish({
      deltas: [
        delta("g1", { position: pos(1, 0) }),
        delta("g2", { position: pos(1, 0) }),
        { ...delta("g3", { position: pos(1, 0) }), siteId: "s2" },
      ],
      alerts: [],
      resolved: [],
    });
    expect(em.sent.map((s) => s.rooms)).toEqual([
      [`live:t:${T}`, `live:s:${T}:s1`],
      [`live:t:${T}`, `live:s:${T}:s2`],
    ]);
    expect(em.sent[0]!.event).toBe(LIVE_EVENTS.guards);
    expect(em.sent[0]!.data).toHaveLength(2);
    expect(em.sent[0]!.data).not.toContainEqual(expect.objectContaining({ tenantId: T }));
  });

  it("raises and closes alerts on live:alert, merges latest positions and updates the due index", async () => {
    const em = new FakeEmitter();
    const { calls, redis } = recorder();
    const index = new MemoryDueIndex();
    await index.add("t:old", new Date(1));
    const pub = new LivePublisher(redis, em, index);
    const alert = {
      alertId: "al1",
      tenantId: T,
      kind: "left_site" as const,
      priority: "high" as const,
      assignmentId: "a1",
      guardId: "g1",
      siteId: "s1",
    };
    await pub.publish({
      deltas: [],
      alerts: [{ ...alert, createdAt: "2026-01-01T00:00:00.000Z" }],
      resolved: [{ ...alert, alertId: "al0", resolvedAt: "2026-01-01T00:01:00.000Z" }],
      watch: [
        { member: "t:a1", at: new Date(5000) },
        { member: "t:old", at: null },
      ],
      latest: [
        {
          tenantId: T,
          guardId: "g1",
          value: { guardId: "g1", assignmentId: "a1", siteId: "s1", zone: "inside" },
        },
      ],
    });
    expect(em.sent.map((s) => [s.event, (s.data as { resolved: boolean }).resolved])).toEqual([
      [LIVE_EVENTS.alert, false],
      [LIVE_EVENTS.alert, true],
    ]);
    expect(em.sent[0]!.data).toMatchObject({ alertId: "al1", kind: "left_site", siteId: "s1" });
    const evals = calls.filter((c) => c[0] === "eval");
    expect(evals).toHaveLength(1);
    expect(evals[0]!.slice(2, 4)).toEqual([1, `guardops:live:${T}`]);
    expect(await index.due(new Date(10_000), 10)).toEqual(["t:a1"]);
  });

  it("a Redis failure is reported, and the map is still updated", async () => {
    const em = new FakeEmitter();
    const redis = {
      eval: async () => {
        throw new Error("redis down");
      },
    };
    const errors: string[] = [];
    const pub = new LivePublisher(redis, em, null);
    await pub.publish(
      {
        deltas: [delta("g1", { position: pos(1, 0) })],
        alerts: [],
        resolved: [],
        latest: [{ tenantId: T, guardId: "g1", value: delta("g1") }],
      },
      0,
      (err, what) => errors.push(`${what}: ${err.message}`),
    );
    expect(errors).toEqual(["latest position: redis down"]);
    expect(em.sent).toHaveLength(1);
  });
});

describe("ping consumer: entries it cannot read", () => {
  it("moves them to the dead stream and acknowledges them, so they are not retried for ever", async () => {
    const { calls, redis } = recorder();
    const errors: string[] = [];
    const c = new PingConsumer(
      null as unknown as Db, // never reached: nothing here is readable
      redis,
      redis,
      new LivePublisher(redis, new FakeEmitter(), null),
      { consumer: "w1", onError: (_e, what) => errors.push(what) },
    );
    await c.handle([
      ["1-0", ["b", "not json"]],
      ["2-0", ["b", JSON.stringify({ tenantId: "nope" })]],
      ["3-0", ["x", "no b field"]],
    ]);
    expect(c.stats.dead).toBe(3);
    expect(calls.filter((x) => x[0] === "xadd").map((x) => x[1])).toEqual([
      PING_DEAD_KEY,
      PING_DEAD_KEY,
      PING_DEAD_KEY,
    ]);
    expect(calls.filter((x) => x[0] === "xack")).toEqual([
      ["xack", PING_STREAM_KEY, PING_STREAM_GROUP, "1-0"],
      ["xack", PING_STREAM_KEY, PING_STREAM_GROUP, "2-0"],
      ["xack", PING_STREAM_KEY, PING_STREAM_GROUP, "3-0"],
    ]);
    expect(calls.filter((x) => x[0] === "xdel")).toHaveLength(3);
    expect(errors).toHaveLength(3);
  });

  it("creating the group twice is fine; other errors are not swallowed", async () => {
    let fail = "BUSYGROUP Consumer Group name already exists";
    const redis = {
      xgroup: async () => {
        throw new Error(fail);
      },
    } as unknown as PipelineRedis;
    const c = new PingConsumer(
      null as unknown as Db,
      redis,
      redis,
      new LivePublisher(redis, new FakeEmitter(), null),
      { consumer: "w1" },
    );
    await expect(c.ensureGroup()).resolves.toBeUndefined();
    fail = "NOPERM";
    await expect(c.ensureGroup()).rejects.toThrow("NOPERM");
  });
});
