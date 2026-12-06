/**
 * `pnpm simulate live` end to end (spec §13): the demo seed, then simulated phones against the real
 * API over HTTP — PIN sign-in, today's shift, signed clock-in, signed location batches (the leaver's
 * batch carries points outside the site), SOS, and clock-out when the simulator stops.
 * Timings are shrunk from minutes to fractions of a second.
 */
import type { AddressInfo } from "node:net";
import { seedDemo } from "@guardops/db";
import { distanceToPolygonM, PING_STREAM_KEY, PingStreamEntry } from "@guardops/shared";
import { LIVE_DEFAULTS, LiveSim } from "@guardops/simulator/live";
import { Redis } from "ioredis";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dockerAvailable, type Stack, startStack } from "./support/harness.js";

describe.skipIf(!dockerAvailable)("simulator live mode against the API", () => {
  let stack: Stack;
  let base: string;
  let redis: Redis;
  let pool: pg.Pool;
  let tenantId: string;
  let sim: LiveSim;
  const logs: string[] = [];

  beforeAll(async () => {
    process.env.RATE_LIMITS = "off"; // many phones sign in from one address
    stack = await startStack();
    await stack.app.listen(0, "127.0.0.1");
    base = `http://127.0.0.1:${(stack.app.getHttpServer().address() as AddressInfo).port}`;
    redis = new Redis(process.env.REDIS_URL!);
    pool = new pg.Pool({ connectionString: process.env.DATABASE_PLATFORM_URL });
    const seeded = await seedDemo(pool, {
      guards: 24,
      sites: 3,
      daysBack: 1,
      daysAhead: 1,
      slug: "sim-live",
      ownerEmail: "owner@sim-live.test",
      ownerPassword: "a-long-demo-password",
      pin: "2468",
      dataKey: process.env.AUTH_DATA_KEY!,
      seed: 3,
    });
    tenantId = seeded.tenantId;
    sim = new LiveSim({
      ...LIVE_DEFAULTS,
      api: base,
      keys: seeded.sim,
      guards: 8,
      sampleSeconds: 0.2,
      uploadEverySeconds: 1,
      leaveShare: 0.25,
      leaveAfterSeconds: 0.4,
      leaveForSeconds: Infinity,
      silentShare: 0.125,
      silentAfterSeconds: 0.6,
      sosAfterSeconds: 0.3,
      concurrency: 4,
      recheckSeconds: 3600,
      log: (l) => logs.push(l),
    });
    await sim.start();
    await new Promise((r) => setTimeout(r, 4000));
    await sim.stop(true);
  }, 600_000);

  afterAll(async () => {
    await redis?.quit();
    await pool?.end();
    await stack?.stop();
    delete process.env.RATE_LIMITS;
  });

  it("signs every phone in, clocks in the ones on shift and keeps them going", () => {
    const s = sim.stats();
    expect(logs.filter((l) => l.startsWith("!"))).toEqual([]);
    expect(s.phones.failed).toBe(0);
    expect(s.phones.signing_in).toBe(0);
    const onShift = sim.phones.filter((p) => p.card);
    expect(onShift.length).toBeGreaterThanOrEqual(4); // a few may be on their rest day
    expect(s.clockIns.accepted ?? 0).toBe(onShift.length);
    expect(s.batches).toBeGreaterThanOrEqual(onShift.length);
  });

  it("stores the signed batches, with the leaver's points outside the site", async () => {
    const entries = (await redis.xrange(PING_STREAM_KEY, "-", "+")).map(([, f]) =>
      PingStreamEntry.parse(JSON.parse(f[1]!)),
    );
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.every((e) => e.tenantId === tenantId)).toBe(true);
    const leaver = sim.phones.find((p) => p.card && p.behaviour === "leaver");
    expect(leaver).toBeDefined();
    const theirs = entries.filter((e) => e.assignmentId === leaver!.card!.assignmentId);
    const furthest = Math.max(
      ...theirs.flatMap((e) =>
        e.points.map((p) => distanceToPolygonM([p.lon, p.lat], leaver!.card!.site.boundary)),
      ),
    );
    expect(furthest).toBeGreaterThan(100);
    // The silent phone stopped sending.
    expect(sim.phones.some((p) => p.state === "silent")).toBe(true);
  });

  it("raises one SOS and clocks out every phone that was tracking when stopped", async () => {
    const { rows } = await pool.query(
      `select type, decision, count(*)::int n from attendance_events
       where tenant_id = $1 group by type, decision order by type, decision`,
      [tenantId],
    );
    const n = (type: string) => rows.filter((r) => r.type === type).reduce((a, r) => a + r.n, 0);
    expect(n("SOS")).toBe(sim.phones.filter((p) => p.card && p.behaviour === "sos").length);
    expect(n("CLOCK_IN")).toBe(sim.phones.filter((p) => p.card).length);
    expect(n("CLOCK_OUT")).toBe(sim.phones.filter((p) => p.card && p.state === "done").length);
    expect(rows.every((r) => r.decision !== "rejected")).toBe(true);
  });
});
