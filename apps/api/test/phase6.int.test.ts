/**
 * Phase 6 (spec §9.7, §12.2, §15, §16): live tracking end to end through the real HTTP API, Redis
 * Stream, worker job and WebSocket, on real Postgres (Timescale) + Redis.
 *
 * | Situation                                              | Expected                                   |
 * | ------------------------------------------------------ | ------------------------------------------ |
 * | Points before consent / before clock-in / tracking off | "stopped" (the app stops; nothing stored)  |
 * | Points signed by another key, or another phone         | 403                                        |
 * | Same batch twice                                       | "duplicate", stored once                   |
 * | Points from before clock-in in a batch                 | dropped                                    |
 * | Inside the site                                        | green on the map                           |
 * | Outside past the grace time                            | red "left site", alert, Today + Home count |
 * | Back inside                                            | alert closed by itself                     |
 * | Presence check answered with a photo                   | counted, check closed                      |
 * | Clock-out                                              | "stopped", off the sweep                   |
 * | Supervisor of another site                             | sees nothing (REST and WebSocket)          |
 * | WebSocket from another website / without sign-in       | refused                                    |
 */
import { createHash, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { checkPresence, ingestPingBatches, schema, selfieKeys, withTenant } from "@guardops/db";
import {
  circlePolygon,
  type EventSelfie,
  LIVE_EVENTS,
  type LiveDelta,
  localDateOf,
  PING_STREAM_KEY,
  PingStreamEntry,
  PRESENCE_DUE_KEY,
  TRACKING_CONSENT_VERSION,
} from "@guardops/shared";
import { eq } from "drizzle-orm";
import { Redis } from "ioredis";
import sharp from "sharp";
import { io, type Socket } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type MemoryStorage, Storage } from "../src/storage/storage.js";
import { Actor, client, dockerAvailable, type Stack, startStack } from "./support/harness.js";
import { asPhone, newGuard, Phone } from "./support/phone.js";

const hasDocker = dockerAvailable();
if (!hasDocker) {
  if (process.env.CI) throw new Error("Docker is required for integration tests in CI.");
  console.warn("\n⚠️  SKIPPING Phase 6 API integration tests: Docker is not available.\n");
}

const TZ = "Africa/Freetown";
const SITE: [number, number] = [-13.2317, 8.4657];
/** ~600 m east: outside the 80 m circle + 100 m buffer. */
const OUTSIDE: [number, number] = [SITE[0] + 0.00545, SITE[1]];
const SITE_B: [number, number] = [SITE[0] + 0.0273, SITE[1]];
const ORIGIN = "http://localhost:3000";
const MIN = 60_000;

type Settings = Record<string, Record<string, unknown> & object>;

describe.skipIf(!hasDocker)("Phase 6 live tracking (real DB + Redis + WebSocket)", () => {
  let stack: Stack;
  let api: ReturnType<typeof client>;
  let owner: Actor;
  let supA: Actor;
  let supB: Actor;
  let tenantId = "";
  let siteA = "";
  let siteB = "";
  let redis: Redis;
  let base = "";
  let storage: MemoryStorage;
  let streamFrom = "0-0";
  const sockets: Socket[] = [];
  /** Shift start (whole minute, an hour ago). */
  let S = 0;
  const T = (m: number) => S + m * MIN;
  const g1 = { id: "", phone: new Phone(), assignmentId: "" };
  const g2 = { id: "", phone: new Phone(), assignmentId: "" };
  const g3 = { id: "", phone: new Phone(), assignmentId: "" };

  const http = () => stack.http;
  const settings = async (patch: (s: Settings) => void) => {
    const company = await api.get(owner, "/v1/company").expect(200);
    const s = structuredClone(company.body.settings) as Settings;
    patch(s);
    await api.send(owner, "put", "/v1/company/settings", s).expect(200);
  };
  const clock = async (p: Phone, e: object) => {
    const r = await asPhone(http(), p, "post", "/v1/me/clock", {
      clock: { bootId: p.bootId, elapsedMs: p.elapsedMs },
      events: [p.signed(e)],
    }).expect(200);
    return r.body.results[0] as { id: string; status: string; reasons: string[] };
  };
  const pings = (p: Phone, body: object, status = 200) =>
    asPhone(http(), p, "post", "/v1/me/pings", p.signed(body)).expect(status);
  /** What the worker's ingestion loop does: read new stream entries and store them. */
  const drain = async () => {
    const rows = await redis.xrange(PING_STREAM_KEY, `(${streamFrom}`, "+");
    if (rows.length) streamFrom = rows.at(-1)![0];
    const entries = rows.map(([, f]) => PingStreamEntry.parse(JSON.parse(f[1]!)));
    return ingestPingBatches(stack.appDb, entries);
  };
  const presence = (assignmentId: string) =>
    withTenant(stack.appDb, tenantId, async (tx) => {
      const [r] = await tx
        .select()
        .from(schema.shiftPresence)
        .where(eq(schema.shiftPresence.assignmentId, assignmentId));
      return r;
    });
  async function connect(a: Actor | null, origin = ORIGIN): Promise<Socket> {
    const s = io(base, {
      transports: ["websocket"],
      reconnection: false,
      forceNew: true,
      extraHeaders: { origin, ...(a ? { cookie: a.cookie } : {}) },
    });
    sockets.push(s);
    await new Promise<void>((resolve, reject) => {
      s.once("connect", () => resolve());
      s.once("connect_error", (e) => reject(e));
    });
    return s;
  }
  const listen = (s: Socket) => {
    const got: LiveDelta[] = [];
    s.on(LIVE_EVENTS.guards, (list: LiveDelta[]) => got.push(...list));
    return got;
  };
  const until = async (ok: () => boolean, ms = 3000) => {
    const end = Date.now() + ms;
    while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  };

  async function shiftAt(guardId: string, start: number, siteId: string) {
    const d = new Date(start);
    const s = await api
      .send(owner, "post", "/v1/shifts", {
        siteId,
        date: localDateOf(d, TZ),
        startTime: d.toISOString().slice(11, 16),
        durationMinutes: 480,
      })
      .expect(201);
    const a = await api
      .send(owner, "post", `/v1/shifts/${s.body.id}/assignments`, { guardId, confirm: true })
      .expect(200);
    return a.body.assignmentId as string;
  }

  async function supervisor(email: string, name: string, siteId: string) {
    await api
      .send(owner, "post", "/v1/users/invitations", { email, fullName: name, role: "SUPERVISOR" })
      .expect(201);
    await api.acceptInvite(email, name, "supervisor password 1");
    const a = new Actor();
    await api.webLogin(a, "/v1/auth", email, "supervisor password 1");
    const users = await api.get(owner, "/v1/users").expect(200);
    const id = (users.body.items ?? users.body).find(
      (u: { email: string }) => u.email === email,
    ).id;
    await api.send(owner, "put", `/v1/users/${id}/sites`, { siteIds: [siteId] }).expect(200);
    return a;
  }

  async function selfie(p: Phone, guardId: string): Promise<EventSelfie> {
    const jpeg = await sharp({
      create: { width: 600, height: 800, channels: 3, background: "#8899aa" },
    })
      .jpeg()
      .toBuffer();
    const photoId = randomUUID();
    const sha256 = createHash("sha256").update(jpeg).digest("hex");
    await asPhone(http(), p, "post", "/v1/me/selfies", { photoId, sha256 }).expect(200);
    await storage.put(
      selfieKeys(tenantId, guardId, photoId).raw,
      new Uint8Array(jpeg),
      "image/jpeg",
    );
    return { photoId, sha256, challenge: "blink", passed: true };
  }

  beforeAll(async () => {
    stack = await startStack();
    await stack.app.listen(0, "127.0.0.1");
    base = `http://127.0.0.1:${(stack.app.getHttpServer().address() as AddressInfo).port}`;
    redis = new Redis(process.env.REDIS_URL!);
    api = client(stack);
    storage = stack.app.get(Storage) as MemoryStorage;
    ({ tenantId, owner } = await api.newCompany("Lion Watch", "owner@lionwatch.test"));
    await settings((s) => {
      s.attendance!.reviewSamplePercent = 0;
      s.shiftRules!.leaveSiteGraceMinutes = 2;
      s.tracking = { ...s.tracking, trackingLostMinutes: 5 };
    });
    const site = (name: string, center: [number, number]) =>
      api
        .send(owner, "post", "/v1/sites", {
          name,
          boundary: circlePolygon(center, 80),
          radiusM: 80,
        })
        .expect(201);
    siteA = (await site("Wharf Gate", SITE)).body.id;
    siteB = (await site("Hill Station", SITE_B)).body.id;
    S = Math.floor((Date.now() - 60 * MIN) / MIN) * MIN;
    const guard = (p: Phone, fullName: string, badgeNumber: string, homeSiteId: string) =>
      newGuard(api, http(), owner, p, { fullName, badgeNumber, homeSiteId });
    g1.id = await guard(g1.phone, "Abu Kamara", "LW-001", siteA);
    g2.id = await guard(g2.phone, "Mariama Jalloh", "LW-002", siteA);
    g3.id = await guard(g3.phone, "Sorie Conteh", "LW-003", siteB);
    g1.assignmentId = await shiftAt(g1.id, S, siteA);
    g2.assignmentId = await shiftAt(g2.id, S, siteA);
    g3.assignmentId = await shiftAt(g3.id, S, siteB);
    supA = await supervisor("supa@lionwatch.test", "Supervisor Wharf", siteA);
    supB = await supervisor("supb@lionwatch.test", "Supervisor Hill", siteB);
  }, 600_000);

  afterAll(async () => {
    for (const s of sockets) s.disconnect();
    redis?.disconnect();
    await stack?.stop();
  });

  describe("who may connect to the live map", () => {
    it("no sign-in, a guard's phone, or another website: refused", async () => {
      await expect(connect(null)).rejects.toThrow();
      const guardCookie = new Actor();
      guardCookie.jar.set("go_at", g1.phone.token);
      await expect(connect(guardCookie)).rejects.toThrow(/FORBIDDEN/);
      await expect(connect(owner, "https://evil.example")).rejects.toThrow();
    });
  });

  describe("on duty", () => {
    let ownerGot: LiveDelta[] = [];
    let supAGot: LiveDelta[] = [];
    let supBGot: LiveDelta[] = [];

    it("points before consent or before clock-in are refused with 'stopped'", async () => {
      ownerGot = listen(await connect(owner));
      supAGot = listen(await connect(supA));
      supBGot = listen(await connect(supB));
      const b = g1.phone.batch(g1.assignmentId, [{ at: Date.now() - 30_000, where: SITE }]);
      expect((await pings(g1.phone, b)).body).toMatchObject({ status: "stopped", accepted: 0 });
      for (const g of [g1, g2, g3]) {
        await asPhone(http(), g.phone, "post", "/v1/me/consents/tracking", {
          version: TRACKING_CONSENT_VERSION,
        }).expect(200);
      }
      const again = g1.phone.batch(g1.assignmentId, [{ at: Date.now() - 30_000, where: SITE }]);
      expect((await pings(g1.phone, again)).body.status).toBe("stopped"); // not clocked in yet
      const today = await asPhone(http(), g1.phone, "get", "/v1/me/today").expect(200);
      expect(today.body.tracking).toMatchObject({
        enabled: true,
        uploadEverySeconds: 120,
        graceMinutes: 2,
        consentVersion: TRACKING_CONSENT_VERSION,
      });
    });

    it("clock-in opens the shift's tracking row, puts it in the sweep and tells the map", async () => {
      const r = await clock(
        g1.phone,
        g1.phone.event(T(2), SITE, { type: "CLOCK_IN", assignmentId: g1.assignmentId }),
      );
      expect(r.status).toBe("accepted");
      const row = await presence(g1.assignmentId);
      expect(row).toMatchObject({ graceMin: 2, lostMin: 5, bufferM: 100, zone: "unknown" });
      expect(row!.clockedInAt.getTime()).toBeCloseTo(T(2), -3);
      expect(Number(await redis.zscore(PRESENCE_DUE_KEY, `${tenantId}:${g1.assignmentId}`))).toBe(
        row!.nextCheckAt!.getTime(),
      );
      await until(() => ownerGot.length > 0 && supAGot.length > 0);
      expect(ownerGot.at(-1)).toMatchObject({ guardId: g1.id, clockedInAt: expect.any(String) });
      expect(supAGot.at(-1)).toMatchObject({ guardId: g1.id });
      expect(supBGot).toEqual([]); // another site's supervisor hears nothing
    });

    it("a batch is checked, dated, streamed once; points before clock-in are dropped", async () => {
      const b = g1.phone.batch(g1.assignmentId, [
        { at: T(1), where: SITE }, // before clock-in
        { at: T(4), where: SITE },
        { at: T(5), where: SITE },
      ]);
      const r = await pings(g1.phone, b);
      expect(r.body).toMatchObject({ status: "accepted", accepted: 2, presenceCheck: null });
      expect((await pings(g1.phone, b)).body.status).toBe("duplicate");
      const stored = await drain();
      expect(stored.stored).toBe(2);
      expect(stored.deltas[0]).toMatchObject({ guardId: g1.id, zone: "inside" });
      const row = await presence(g1.assignmentId);
      expect(row!.zone).toBe("inside");
      expect(row!.lastPingAt!.getTime()).toBeCloseTo(T(5), -3);
    });

    it("another key, another phone or another guard's shift: refused", async () => {
      const b = g1.phone.batch(g1.assignmentId, [{ at: Date.now(), where: SITE }]);
      const forged = { ...g2.phone.signed(b) };
      await asPhone(http(), g1.phone, "post", "/v1/me/pings", forged).expect(403);
      // g2's own phone, naming g2's device, but g1's shift: no open shift for g2 → stopped.
      const other = g2.phone.batch(g1.assignmentId, [{ at: Date.now(), where: SITE }]);
      expect((await pings(g2.phone, other)).body.status).toBe("stopped");
      // g2's token with g1's device id: not this session's phone.
      await asPhone(http(), g2.phone, "post", "/v1/me/pings", g2.phone.signed(b)).expect(403);
    });

    it("outside past the grace time: red 'left site', an alert, counted on Today and Home", async () => {
      await pings(
        g1.phone,
        g1.phone.batch(g1.assignmentId, [
          { at: T(10), where: OUTSIDE },
          { at: T(13), where: OUTSIDE },
        ]),
      );
      const r = await drain();
      expect(r.alerts).toMatchObject([{ kind: "left_site", priority: "high" }]);
      const alerts = await api.get(owner, "/v1/alerts?open=1").expect(200);
      expect(alerts.body.map((a: { kind: string }) => a.kind)).toContain("left_site");

      const snap = await api.get(owner, "/v1/live/snapshot").expect(200);
      const mine = snap.body.guards.find((g: { guardId: string }) => g.guardId === g1.id);
      expect(mine).toMatchObject({ zone: "left", siteName: "Wharf Gate" });
      expect(mine.position).toMatchObject({ lat: OUTSIDE[1], lon: OUTSIDE[0] });
      // g2 never clocked in, an hour after the start: on the map as late.
      expect(snap.body.guards.map((g: { guardId: string }) => g.guardId)).toContain(g2.id);

      const sum = await api.get(owner, "/v1/live/summary").expect(200);
      // Shifts started an hour ago count for today unless that was before midnight.
      const sameDay = localDateOf(new Date(S), TZ) === localDateOf(new Date(), TZ);
      expect(sum.body).toMatchObject({
        onDuty: 1,
        leftSite: 1,
        late: 2,
        expectedToday: sameDay ? 3 : 0,
      });

      const today = await api.get(owner, "/v1/today").expect(200);
      const byGuard = Object.fromEntries(
        today.body.items.map((i: { guardName: string; reason: string }) => [i.guardName, i.reason]),
      );
      expect(byGuard).toEqual({
        "Abu Kamara": "left_site",
        "Mariama Jalloh": "late",
        "Sorie Conteh": "late",
      });
      expect(today.body.counts).toMatchObject({ danger: 3 });
      const onlyB = await api.get(supB, "/v1/today").expect(200);
      expect(onlyB.body.items.map((i: { guardName: string }) => i.guardName)).toEqual([
        "Sorie Conteh",
      ]);
      const snapB = await api.get(supB, "/v1/live/snapshot").expect(200);
      expect(snapB.body.guards.map((g: { guardId: string }) => g.guardId)).not.toContain(g1.id);
    });

    it("back inside: the alert closes by itself; the route shows every point and event", async () => {
      await pings(g1.phone, g1.phone.batch(g1.assignmentId, [{ at: T(20), where: SITE }]));
      const r = await drain();
      expect(r.resolved).toHaveLength(1);
      expect((await presence(g1.assignmentId))!.zone).toBe("inside");
      const route = await api.get(owner, `/v1/live/route/${g1.assignmentId}`).expect(200);
      expect(route.body.points).toHaveLength(5);
      expect(route.body.events.map((e: { type: string }) => e.type)).toEqual([
        "CLOCK_IN",
        "ZONE_EXIT",
        "ZONE_RETURN",
      ]);
      await api.get(supB, `/v1/live/route/${g1.assignmentId}`).expect(404);
    });
  });

  describe("random presence check", () => {
    it("the phone hears about it with its next batch; a photo answer counts and closes it", async () => {
      await clock(
        g3.phone,
        g3.phone.event(T(3), SITE_B, { type: "CLOCK_IN", assignmentId: g3.assignmentId }),
      );
      // A check planned a minute ago (plans are random; this one is set by hand).
      await stack.admin.query(
        `update shift_presence set presence_plan = array[$2::timestamptz] where assignment_id = $1`,
        [g3.assignmentId, new Date(Date.now() - MIN)],
      );
      await checkPresence(stack.appDb, tenantId, g3.assignmentId, new Date());
      const r = await pings(
        g3.phone,
        g3.phone.batch(g3.assignmentId, [{ at: Date.now() - 5_000, where: SITE_B }]),
      );
      const check = r.body.presenceCheck as { id: string; dueBy: string };
      expect(check.id).toBeTruthy();
      const answer = await clock(
        g3.phone,
        g3.phone.event(Date.now(), SITE_B, {
          type: "PRESENCE_CHECK",
          assignmentId: g3.assignmentId,
          presence: { checkId: check.id },
          selfie: await selfie(g3.phone, g3.id),
        }),
      );
      expect(answer).toMatchObject({ status: "accepted", reasons: [] });
      const row = await presence(g3.assignmentId);
      expect(row).toMatchObject({ presenceCheckId: null, presenceAnswered: 1, presenceMissed: 0 });
      const again = await pings(
        g3.phone,
        g3.phone.batch(g3.assignmentId, [{ at: Date.now() - 2_000, where: SITE_B }]),
      );
      expect(again.body.presenceCheck).toBeNull();
    });

    it("an answer without a photo goes to Needs checking", async () => {
      const r = await clock(
        g3.phone,
        g3.phone.event(Date.now(), SITE_B, {
          type: "PRESENCE_CHECK",
          assignmentId: g3.assignmentId,
          presence: { checkId: randomUUID() },
        }),
      );
      expect(r).toMatchObject({ status: "flagged", reasons: ["SELFIE_MISSING"] });
    });
  });

  describe("off duty", () => {
    it("clock-out stops tracking: 'stopped', out of the sweep, off the live list", async () => {
      await clock(
        g1.phone,
        g1.phone.event(Date.now() - 10_000, SITE, {
          type: "CLOCK_OUT",
          assignmentId: g1.assignmentId,
        }),
      );
      expect((await presence(g1.assignmentId))!.clockedOutAt).not.toBeNull();
      expect(await redis.zscore(PRESENCE_DUE_KEY, `${tenantId}:${g1.assignmentId}`)).toBeNull();
      const late = g1.phone.batch(g1.assignmentId, [{ at: Date.now(), where: SITE }]);
      expect((await pings(g1.phone, late)).body.status).toBe("stopped");
    });

    it("tracking switched off for the company: the phone is told to stop", async () => {
      await settings((s) => {
        s.tracking = { ...s.tracking, enabled: false };
      });
      const b = g3.phone.batch(g3.assignmentId, [{ at: Date.now(), where: SITE_B }]);
      expect((await pings(g3.phone, b)).body.status).toBe("stopped");
    });
  });
});
