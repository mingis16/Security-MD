/**
 * Phase 6 acceptance (spec §15, §18): the whole live path with the worker's real pipeline —
 *
 *   phone → POST /v1/me/pings → Redis Stream → PingConsumer → Postgres → Socket.IO Redis emitter
 *     → the API's WebSocket → the browser
 *
 * | Situation                                            | Expected                                      |
 * | ---------------------------------------------------- | --------------------------------------------- |
 * | A real phone's batch                                 | reaches the map socket; latest position kept  |
 * | Outside past grace / back inside                     | live:alert raised, then closed                |
 * | Phone silent past the limit (sweep)                  | tracking lost: amber, alert pushed            |
 * | 1,000 guards sending at once                         | all on the map, p95 delay under 5 s           |
 * | Half of them outside past grace                      | exactly those 500 red "left site", 500 green  |
 *
 * The 1,000 guards' shifts and batches are written straight to the database and stream (exactly the
 * rows and entries the API writes) so the test measures the pipeline, not 1,000 phone activations.
 */
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import {
  type DueIndex,
  LivePublisher,
  PingConsumer,
  type PipelineRedis,
  processDuePresence,
} from "@guardops/db";
import {
  circlePolygon,
  LIVE_EVENTS,
  LIVE_SOCKET_KEY,
  type LiveAlertEvent,
  type LiveDelta,
  type LiveGuard,
  liveHashKey,
  livePin,
  localDateOf,
  PING_STREAM_KEY,
  type PingStreamEntry,
  PRESENCE_DUE_KEY,
  TRACKING_CONSENT_VERSION,
} from "@guardops/shared";
import { Emitter } from "@socket.io/redis-emitter";
import { Redis } from "ioredis";
import { io, type Socket } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Actor, client, dockerAvailable, type Stack, startStack } from "./support/harness.js";
import { asPhone, newGuard, Phone } from "./support/phone.js";

const hasDocker = dockerAvailable();
if (!hasDocker) {
  if (process.env.CI) throw new Error("Docker is required for integration tests in CI.");
  console.warn("\n⚠️  SKIPPING live pipeline integration tests: Docker is not available.\n");
}

const TZ = "Africa/Freetown";
const SITE: [number, number] = [-13.2317, 8.4657];
const OUTSIDE: [number, number] = [SITE[0] + 0.00545, SITE[1]];
const ORIGIN = "http://localhost:3000";
const MIN = 60_000;
const GUARDS = 1000;

/** Redis due index (same commands as the worker's RedisDueIndex). */
class RedisIndex implements DueIndex {
  constructor(private readonly r: Redis) {}
  async add(m: string, at: Date) {
    await this.r.zadd(PRESENCE_DUE_KEY, at.getTime(), m);
  }
  async watch(m: string, at: Date) {
    await this.r.zadd(PRESENCE_DUE_KEY, "LT", at.getTime(), m);
  }
  async due(now: Date, limit: number) {
    return this.r.zrangebyscore(PRESENCE_DUE_KEY, "-inf", now.getTime(), "LIMIT", 0, limit);
  }
  async remove(m: string) {
    await this.r.zrem(PRESENCE_DUE_KEY, m);
  }
}

const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.ceil(xs.length * 0.95) - 1]!;

describe.skipIf(!hasDocker)("live pipeline: phone → stream → worker → map (real stack)", () => {
  let stack: Stack;
  let api: ReturnType<typeof client>;
  let owner: Actor;
  let tenantId = "";
  let siteId = "";
  let base = "";
  let redis: Redis;
  let reader: Redis;
  let publisher: LivePublisher;
  let consumer: PingConsumer;
  let index: RedisIndex;
  let running = true;
  let loop: Promise<void> = Promise.resolve();
  let flusher: NodeJS.Timeout;
  const sockets: Socket[] = [];
  const pipelineErrors: string[] = [];
  const g = { id: "", phone: new Phone(), assignmentId: "" };
  let S = 0;

  const http = () => stack.http;
  const until = async (ok: () => boolean, ms = 5000) => {
    const end = Date.now() + ms;
    while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  };

  async function connect(a: Actor): Promise<Socket> {
    const s = io(base, {
      transports: ["websocket"],
      reconnection: false,
      forceNew: true,
      extraHeaders: { origin: ORIGIN, cookie: a.cookie },
    });
    sockets.push(s);
    await new Promise<void>((resolve, reject) => {
      s.once("connect", () => resolve());
      s.once("connect_error", (e) => reject(e));
    });
    return s;
  }

  beforeAll(async () => {
    stack = await startStack();
    await stack.app.listen(0, "127.0.0.1");
    base = `http://127.0.0.1:${(stack.app.getHttpServer().address() as AddressInfo).port}`;
    api = client(stack);
    ({ tenantId, owner } = await api.newCompany("Delta Guard", "owner@deltaguard.test", {
      plan: "premium",
    }));
    const company = await api.get(owner, "/v1/company").expect(200);
    const s = structuredClone(company.body.settings);
    s.attendance.reviewSamplePercent = 0;
    s.shiftRules.leaveSiteGraceMinutes = 2;
    s.tracking = { ...s.tracking, trackingLostMinutes: 5 };
    await api.send(owner, "put", "/v1/company/settings", s).expect(200);
    siteId = (
      await api
        .send(owner, "post", "/v1/sites", {
          name: "Kissy Depot",
          boundary: circlePolygon(SITE, 80),
          radiusM: 80,
        })
        .expect(201)
    ).body.id;

    // The worker's pipeline, wired exactly as in apps/worker (tracking.processor.ts).
    redis = new Redis(process.env.REDIS_URL!, { maxRetriesPerRequest: null });
    reader = new Redis(process.env.REDIS_URL!, { maxRetriesPerRequest: null });
    index = new RedisIndex(redis);
    const emitter = new Emitter(redis, { key: LIVE_SOCKET_KEY });
    publisher = new LivePublisher(
      redis as unknown as PipelineRedis,
      { emit: (rooms, event, data) => emitter.to(rooms).emit(event, data) },
      index,
    );
    consumer = new PingConsumer(
      stack.appDb,
      reader as unknown as PipelineRedis,
      redis as unknown as PipelineRedis,
      publisher,
      {
        consumer: "test-worker",
        blockMs: 200,
        onError: (err, what) => pipelineErrors.push(`${what}: ${err.message}`),
      },
    );
    await consumer.ensureGroup();
    loop = (async () => {
      while (running) await consumer.readNew().catch(() => undefined);
    })();
    flusher = setInterval(() => publisher.flush(), 250);

    // One real guard through the real API.
    S = Math.floor((Date.now() - 30 * MIN) / MIN) * MIN;
    g.id = await newGuard(api, http(), owner, g.phone, {
      fullName: "Fatmata Sesay",
      badgeNumber: "DG-001",
      homeSiteId: siteId,
    });
    const d = new Date(S);
    const shift = await api
      .send(owner, "post", "/v1/shifts", {
        siteId,
        date: localDateOf(d, TZ),
        startTime: d.toISOString().slice(11, 16),
        durationMinutes: 480,
      })
      .expect(201);
    g.assignmentId = (
      await api
        .send(owner, "post", `/v1/shifts/${shift.body.id}/assignments`, {
          guardId: g.id,
          confirm: true,
        })
        .expect(200)
    ).body.assignmentId;
    await asPhone(http(), g.phone, "post", "/v1/me/consents/tracking", {
      version: TRACKING_CONSENT_VERSION,
    }).expect(200);
    const clockIn = g.phone.event(S + 2 * MIN, SITE, {
      type: "CLOCK_IN",
      assignmentId: g.assignmentId,
    });
    const r = await asPhone(http(), g.phone, "post", "/v1/me/clock", {
      clock: { bootId: g.phone.bootId, elapsedMs: g.phone.elapsedMs },
      events: [g.phone.signed(clockIn)],
    }).expect(200);
    expect(r.body.results[0].status).toBe("accepted");
  }, 600_000);

  afterAll(async () => {
    running = false;
    clearInterval(flusher);
    for (const s of sockets) s.disconnect();
    reader?.disconnect();
    await loop;
    redis?.disconnect();
    await stack?.stop();
  });

  describe("one real phone", () => {
    let guards: LiveDelta[] = [];
    const alerts: LiveAlertEvent[] = [];

    it("a batch reaches the map within seconds and the latest position is kept", async () => {
      const s = await connect(owner);
      s.on(LIVE_EVENTS.guards, (l: LiveDelta[]) => (guards = guards.concat(l)));
      s.on(LIVE_EVENTS.alert, (a: LiveAlertEvent) => alerts.push(a));
      const sent = Date.now();
      const res = await asPhone(
        http(),
        g.phone,
        "post",
        "/v1/me/pings",
        // Dated 6 minutes ago so the next test's (newer) points decide the zone.
        g.phone.signed(g.phone.batch(g.assignmentId, [{ at: sent - 6 * MIN, where: SITE }])),
      ).expect(200);
      expect(res.body.status).toBe("accepted");
      await until(() => guards.some((d) => d.position));
      const got = guards.find((d) => d.position)!;
      expect(got).toMatchObject({
        guardId: g.id,
        siteId,
        zone: "inside",
        position: { lat: SITE[1], lon: SITE[0] },
      });
      expect(got).not.toHaveProperty("tenantId");
      expect(Date.now() - sent).toBeLessThan(5000);
      const cached = JSON.parse((await redis.hget(liveHashKey(tenantId), g.id))!);
      expect(cached).toMatchObject({ assignmentId: g.assignmentId, zone: "inside" });
      expect(await redis.xlen(PING_STREAM_KEY)).toBe(0); // acknowledged and deleted
    });

    it("outside past the grace time raises live:alert; coming back closes it", async () => {
      const now = Date.now();
      await asPhone(
        http(),
        g.phone,
        "post",
        "/v1/me/pings",
        g.phone.signed(
          g.phone.batch(g.assignmentId, [
            { at: now - 4 * MIN, where: OUTSIDE },
            { at: now - 15_000, where: OUTSIDE },
          ]),
        ),
      ).expect(200);
      await until(() => alerts.length > 0);
      expect(alerts[0]).toMatchObject({
        kind: "left_site",
        priority: "high",
        guardId: g.id,
        siteId,
        resolved: false,
      });
      await until(() => guards.some((d) => d.zone === "left"));
      expect(guards.find((d) => d.zone === "left")!.position).toMatchObject({ lat: OUTSIDE[1] });

      await asPhone(
        http(),
        g.phone,
        "post",
        "/v1/me/pings",
        g.phone.signed(g.phone.batch(g.assignmentId, [{ at: Date.now() - 5_000, where: SITE }])),
      ).expect(200);
      await until(() => alerts.length > 1);
      expect(alerts[1]).toMatchObject({
        alertId: alerts[0]!.alertId,
        resolved: true,
        kind: "left_site",
      });
      // Zone-only fields never wipe the stored position.
      const cached = JSON.parse((await redis.hget(liveHashKey(tenantId), g.id))!);
      expect(cached.position).toMatchObject({ lat: SITE[1], lon: SITE[0] });
    });

    it("the sweep: a silent phone turns amber 'tracking lost' on the map, with an alert", async () => {
      const later = new Date(Date.now() + 6 * MIN); // silence limit is 5 minutes
      const r = await processDuePresence(stack.appDb, index, later);
      expect(r.alerts.map((a) => a.kind)).toEqual(["tracking_lost"]);
      expect(r.alerts[0]).toMatchObject({ guardId: g.id });
      await publisher.publish(r);
      await until(() => guards.some((d) => d.tracking === "lost"));
      await until(() => alerts.some((a) => a.kind === "tracking_lost"));
      expect(alerts.at(-1)).toMatchObject({ kind: "tracking_lost", priority: "low" });
      expect(pipelineErrors).toEqual([]);
    });
  });

  describe(`${GUARDS} guards at once`, () => {
    const shifts: { guardId: string; assignmentId: string; out: boolean }[] = [];

    beforeAll(async () => {
      const start = new Date(Date.now() - 60 * MIN);
      const end = new Date(start.getTime() + 8 * 3600_000);
      for (let i = 0; i < GUARDS; i++)
        shifts.push({ guardId: randomUUID(), assignmentId: randomUUID(), out: i % 2 === 1 });
      const q = (sql: string, params: unknown[]) => stack.admin.query(sql, params);
      const guardIds = shifts.map((x) => x.guardId);
      const shiftIds = shifts.map(() => randomUUID());
      const asgIds = shifts.map((x) => x.assignmentId);
      await q(
        `insert into users (id, tenant_id, role, full_name)
         select id, $2, 'GUARD', 'Sim Guard ' || n from unnest($1::uuid[]) with ordinality as u(id, n)`,
        [guardIds, tenantId],
      );
      await q(
        `insert into shifts (id, tenant_id, site_id, start_at, end_at)
         select id, $2, $3, $4, $5 from unnest($1::uuid[]) as u(id)`,
        [shiftIds, tenantId, siteId, start, end],
      );
      await q(
        `insert into shift_assignments (id, tenant_id, shift_id, guard_id, start_at, end_at, status)
         select a, $4, s, g, $5, $6, 'on_duty'
         from unnest($1::uuid[], $2::uuid[], $3::uuid[]) as u(a, s, g)`,
        [asgIds, shiftIds, guardIds, tenantId, start, end],
      );
      // The row the API writes at clock-in (tracking.service.ts sync): settings copied, zone unknown.
      await q(
        `insert into shift_presence (assignment_id, tenant_id, guard_id, site_id, start_at, end_at,
           clocked_in_at, grace_min, lost_min, buffer_m, upload_s, presence_plan, answer_min)
         select a, $3, g, $4, $5, $6, $5, 2, 5, 100, 120, '{}', 3
         from unnest($1::uuid[], $2::uuid[]) as u(a, g)`,
        [asgIds, guardIds, tenantId, siteId, start, end],
      );
    }, 120_000);

    it("all reach the map with p95 delay under 5 s, and exactly the right pins", async () => {
      const s = await connect(owner);
      const firstSeen = new Map<string, number>();
      const delays: number[] = [];
      let leftAlerts = 0;
      s.on(LIVE_EVENTS.guards, (list: LiveDelta[]) => {
        const t = Date.now();
        for (const d of list) {
          if (!d.position || !d.acceptedAt || firstSeen.has(d.guardId)) continue;
          firstSeen.set(d.guardId, t);
          delays.push(t - new Date(d.acceptedAt).getTime());
        }
      });
      const leftFor = new Set<string>();
      s.on(LIVE_EVENTS.alert, (a: LiveAlertEvent) => {
        if (a.kind !== "left_site" || a.resolved) return;
        leftAlerts++;
        leftFor.add(a.guardId);
      });

      // Like the API: XADD per accepted batch. Sent over ~2.5 s (real phones: ~8 a second).
      const now = Date.now();
      for (let chunk = 0; chunk < 10; chunk++) {
        const pipe = redis.pipeline();
        for (const x of shifts.slice(chunk * 100, chunk * 100 + 100)) {
          const where = x.out ? OUTSIDE : SITE;
          const times = x.out ? [now - 200_000, now - 100_000, now - 10_000] : [now - 30_000];
          const entry: PingStreamEntry = {
            tenantId,
            guardId: x.guardId,
            assignmentId: x.assignmentId,
            siteId,
            batchId: randomUUID(),
            acceptedAt: new Date().toISOString(),
            points: times.map((t, seq) => ({
              seq,
              t: new Date(t).toISOString(),
              lat: where[1],
              lon: where[0],
              acc: 10,
              speed: null,
              battery: 70,
              mock: false,
            })),
          };
          pipe.xadd(PING_STREAM_KEY, "MAXLEN", "~", 1_000_000, "*", "b", JSON.stringify(entry));
        }
        await pipe.exec();
        await new Promise((r) => setTimeout(r, 250));
      }

      await until(() => firstSeen.size >= GUARDS && leftAlerts >= GUARDS / 2, 30_000);
      expect(firstSeen.size).toBe(GUARDS);
      const worst = p95(delays);
      console.warn(
        `live pipeline, ${GUARDS} guards: p95 ${worst} ms, max ${Math.max(...delays)} ms, min ${Math.min(...delays)} ms`,
      );
      expect(worst).toBeLessThan(5000);
      expect(leftAlerts).toBe(GUARDS / 2);
      expect([...leftFor].sort()).toEqual(
        shifts
          .filter((x) => x.out)
          .map((x) => x.guardId)
          .sort(),
      );
      expect(pipelineErrors).toEqual([]);

      // The map's first load agrees exactly: positions, zones and pin colours.
      const snap = await api.get(owner, "/v1/live/snapshot").expect(200);
      const at = new Date();
      const byGuard = new Map<string, LiveGuard>(
        snap.body.guards.map((x: LiveGuard) => [x.guardId, x]),
      );
      const pins = { ok: 0, danger: 0, other: 0 };
      for (const x of shifts) {
        const live = byGuard.get(x.guardId)!;
        const where = x.out ? OUTSIDE : SITE;
        expect(live.position).toMatchObject({ lat: where[1], lon: where[0] });
        expect(live.zone).toBe(x.out ? "left" : "inside");
        const pin = livePin({
          now: at,
          startAt: new Date(live.startAt),
          endAt: new Date(live.endAt),
          clockedInAt: live.clockedInAt ? new Date(live.clockedInAt) : null,
          clockedOutAt: null,
          zone: live.zone,
          tracking: live.tracking,
          accuracyM: live.position?.accuracyM ?? null,
          accuracyThresholdM: live.accuracyThresholdM,
          sosAt: null,
        });
        if (pin.status === "ok") pins.ok++;
        else if (pin.status === "danger" && pin.reason === "left_site") pins.danger++;
        else pins.other++;
      }
      expect(pins).toEqual({ ok: GUARDS / 2, danger: GUARDS / 2, other: 0 });
      const sum = await api.get(owner, "/v1/live/summary").expect(200);
      expect(sum.body.leftSite).toBe(GUARDS / 2);
      expect(sum.body.onDuty).toBeGreaterThanOrEqual(GUARDS);
    }, 120_000);
  });
});
