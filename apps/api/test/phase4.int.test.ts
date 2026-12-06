/**
 * Phase 4 (spec §18 "done when"): every cheating method gets the expected result — fake GPS, wrong
 * phone, changed phone clock, outside the boundary, QR only, offline — plus impossible travel, failed
 * phone integrity, the "Needs checking" queue, reviews, corrections and the registered face photo.
 * End to end through the real HTTP API on real Postgres + Redis.
 *
 * | Cheating method                        | Expected            | Reason                     |
 * | -------------------------------------- | ------------------- | -------------------------- |
 * | Honest clock-in at the site            | accepted            | —                          |
 * | Fake GPS app                           | rejected (+ alert)  | MOCK_LOCATION              |
 * | Event signed by another phone          | rejected            | BAD_SIGNATURE              |
 * | Phone that failed the integrity check  | rejected            | INTEGRITY_FAILED           |
 * | Phone clock moved forward              | flagged             | CLOCK_TAMPERED             |
 * | Outside the site boundary              | flagged             | OUTSIDE_BOUNDARY           |
 * | Teleport (100 km in seconds)           | flagged             | IMPOSSIBLE_TRAVEL          |
 * | QR poster only (no GPS) + selfie       | flagged             | QR_ONLY                    |
 * | QR poster only, no selfie              | flagged             | QR_ONLY, SELFIE_MISSING    |
 * | Unknown / other site's QR code         | flagged             | QR_INVALID / QR_WRONG_SITE |
 * | Maximum strictness, no QR scan         | flagged             | QR_MISSING                 |
 * | Offline, same boot (time provable)     | accepted, real time | —                          |
 * | Offline after restart, no anchor/GNSS  | flagged             | TIME_UNVERIFIED            |
 *
 * Needs Docker. In CI (CI=true) a missing Docker is a hard failure; locally it skips with a warning.
 */
import { createHash, generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import {
  faceKey,
  type ObjectStore,
  processReferencePhoto,
  purgeLeftGuardPhotos,
  schema,
  selfieKeys,
  withTenant,
} from "@guardops/db";
import {
  CHECKPOINT_QR_PREFIX,
  circlePolygon,
  type EventSelfie,
  type GuardEventPayload,
  localDateOf,
} from "@guardops/shared";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PushNotifier, type QueuedPushNotifier } from "../src/notify/push.js";
import { JobQueue, type MemoryJobQueue } from "../src/queue/job-queue.js";
import { type MemoryStorage, Storage } from "../src/storage/storage.js";
import { Actor, client, dockerAvailable, type Stack, startStack } from "./support/harness.js";

const hasDocker = dockerAvailable();
if (!hasDocker) {
  if (process.env.CI) throw new Error("Docker is required for integration tests in CI.");
  console.warn(
    "\n⚠️  SKIPPING Phase 4 API integration tests: Docker is not available on this machine.\n",
  );
}

const TZ = "Africa/Freetown"; // UTC+0
const SITE: [number, number] = [-13.2317, 8.4657];
/** ~600 m east of the site: outside (80 m circle + 100 m buffer) but reachable on foot. */
const NEAR_OUTSIDE: [number, number] = [SITE[0] + 0.00545, SITE[1]];
/** ~3 km east: the second site. */
const SITE_B: [number, number] = [SITE[0] + 0.0273, SITE[1]];
/** ~100 km east. */
const FAR_AWAY: [number, number] = [SITE[0] + 0.908, SITE[1]];
const APP_VERSION = "1.1.0";

type Settings = Record<string, Record<string, unknown> & object> & { strictness?: string };

class Phone {
  readonly keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  bootId = "boot-1";
  elapsedMs = 50_000_000;
  deviceId = "";
  token = "";

  get publicKey(): string {
    return (this.keys.publicKey.export({ type: "spki", format: "der" }) as Buffer).toString(
      "base64",
    );
  }

  event(p: Partial<GuardEventPayload> & Pick<GuardEventPayload, "type">): GuardEventPayload {
    return {
      v: 1,
      id: crypto.randomUUID(),
      deviceId: this.deviceId,
      assignmentId: null,
      clientTime: new Date().toISOString(),
      clock: { bootId: this.bootId, elapsedMs: this.elapsedMs },
      location: this.at(SITE),
      selfie: null,
      offline: false,
      appVersion: APP_VERSION,
      ...p,
    };
  }

  at([lon, lat]: [number, number], accuracyM = 12) {
    return { lat, lon, accuracyM, fixTime: Date.now(), mocked: false };
  }

  signed(e: GuardEventPayload, key: KeyObject = this.keys.privateKey) {
    const payload = JSON.stringify(e);
    return { payload, signature: sign("sha256", Buffer.from(payload), key).toString("base64") };
  }
}

interface Result {
  id: string;
  status: string;
  reasons: string[];
  trustedTime: string;
}

describe.skipIf(!hasDocker)("Phase 4 verification engine (real DB + Redis)", () => {
  let stack: Stack;
  let api: ReturnType<typeof client>;
  let owner: Actor;
  let supA: Actor;
  let supB: Actor;
  let tenantId = "";
  let siteA = "";
  let siteB = "";
  let qrA = "";
  let qrB = "";
  const g1 = { id: "", phone: new Phone(), assignmentId: "" };
  const g2 = { id: "", phone: new Phone(), assignmentId: "" };
  let storage: MemoryStorage;
  let queue: MemoryJobQueue;
  let push: QueuedPushNotifier;
  let store: ObjectStore;
  let tamperedId = "";
  let mockEventId = "";

  const http = () => stack.http;
  const asPhone = (p: Phone, method: "get" | "post", url: string, body?: object) => {
    const r = request(http())
      [method](url)
      .set("authorization", `Bearer ${p.token}`)
      .set("x-app-version", APP_VERSION);
    return body ? r.send(body) : r;
  };
  const clock = async (p: Phone, e: { payload: string; signature: string }): Promise<Result> => {
    const r = await asPhone(p, "post", "/v1/me/clock", {
      clock: { bootId: p.bootId, elapsedMs: p.elapsedMs },
      events: [e],
    }).expect(200);
    return r.body.results[0] as Result;
  };
  const assignment = (id: string) =>
    withTenant(stack.appDb, tenantId, async (tx) => {
      const [a] = await tx
        .select()
        .from(schema.shiftAssignments)
        .where(eq(schema.shiftAssignments.id, id));
      return a!;
    });
  const settings = async (patch: (s: Settings) => void) => {
    const company = await api.get(owner, "/v1/company").expect(200);
    const s = structuredClone(company.body.settings) as Settings;
    patch(s);
    await api.send(owner, "put", "/v1/company/settings", s).expect(200);
  };

  async function newGuard(name: string, badge: string) {
    const g = await api
      .send(owner, "post", "/v1/staff", { fullName: name, badgeNumber: badge, homeSiteId: siteA })
      .expect(201);
    return g.body.id as string;
  }

  async function activate(guardId: string, p: Phone) {
    const code = await api.send(owner, "post", `/v1/staff/${guardId}/activation-code`).expect(201);
    const r = await request(http())
      .post("/v1/auth/guard/activate")
      .set("x-app-version", APP_VERSION)
      .send({
        code: code.body.code,
        pin: "2468",
        device: { platform: "android", appVersion: APP_VERSION, publicKey: p.publicKey },
        photoConsentVersion: 1,
      })
      .expect(200);
    p.deviceId = r.body.deviceId;
    p.token = r.body.accessToken;
  }

  /** A shift for one guard that started 10 minutes ago (8 h long). */
  async function shiftNow(guardId: string, siteId = siteA) {
    const start = new Date(Date.now() - 10 * 60_000);
    const s = await api
      .send(owner, "post", "/v1/shifts", {
        siteId,
        date: localDateOf(start, TZ),
        startTime: start.toISOString().slice(11, 16),
        durationMinutes: 480,
      })
      .expect(201);
    const a = await api
      .send(owner, "post", `/v1/shifts/${s.body.id}/assignments`, { guardId, confirm: true })
      .expect(200);
    return a.body.assignmentId as string;
  }

  /** What the phone does: take a photo, get an upload link, PUT it. */
  async function uploadPhoto(p: Phone, guardId: string, exif = false) {
    let img = sharp({ create: { width: 800, height: 1000, channels: 3, background: "#8899aa" } });
    if (exif) img = img.withExif({ IFD0: { Make: "Tecno", Model: "Spark 10" } });
    const jpeg = await img.jpeg().toBuffer();
    const photoId = crypto.randomUUID();
    const sha256 = createHash("sha256").update(jpeg).digest("hex");
    await asPhone(p, "post", "/v1/me/selfies", { photoId, sha256 }).expect(200);
    await storage.put(
      selfieKeys(tenantId, guardId, photoId).raw,
      new Uint8Array(jpeg),
      "image/jpeg",
    );
    return { photoId, sha256 };
  }
  const selfieFor = async (p: Phone, guardId: string): Promise<EventSelfie> => ({
    ...(await uploadPhoto(p, guardId)),
    challenge: "turn_left",
    passed: true,
  });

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

  beforeAll(async () => {
    stack = await startStack();
    api = client(stack);
    storage = stack.app.get(Storage) as MemoryStorage;
    queue = stack.app.get(JobQueue) as MemoryJobQueue;
    push = stack.app.get(PushNotifier) as QueuedPushNotifier;
    store = {
      get: (k) => storage.get(k),
      put: (k, b, t) => storage.put(k, b, t),
      delete: (k) => storage.delete(k),
    };
    ({ tenantId, owner } = await api.newCompany("Freetown Shield", "owner@shield.test"));
    // No random checks while testing the rules (they are tested on their own below).
    await settings((s) => {
      s.attendance!.reviewSamplePercent = 0;
    });

    const site = (name: string, center: [number, number]) =>
      api
        .send(owner, "post", "/v1/sites", {
          name,
          boundary: circlePolygon(center, 80),
          radiusM: 80,
        })
        .expect(201);
    siteA = (await site("Port Gate", SITE)).body.id;
    siteB = (await site("Airport Road", SITE_B)).body.id;
    const poster = async (siteId: string) => {
      const post = await api
        .send(owner, "post", `/v1/sites/${siteId}/posts`, { name: "Gate" })
        .expect(201);
      const cp = await api
        .send(owner, "post", `/v1/posts/${post.body.id}/checkpoints`, { label: "Gate poster" })
        .expect(201);
      return `${CHECKPOINT_QR_PREFIX}${cp.body.tagUid}`;
    };
    qrA = await poster(siteA);
    qrB = await poster(siteB);

    g1.id = await newGuard("Ibrahim Sesay", "FS-001");
    g2.id = await newGuard("Fatmata Bangura", "FS-002");
    await activate(g1.id, g1.phone);
    await activate(g2.id, g2.phone);
    g1.assignmentId = await shiftNow(g1.id);
    g2.assignmentId = await shiftNow(g2.id);
    supA = await supervisor("supa@shield.test", "Supervisor Port", siteA);
    supB = await supervisor("supb@shield.test", "Supervisor Airport", siteB);
  }, 600_000);

  afterAll(async () => {
    await stack?.stop();
  });

  // ── the cheating matrix ──────────────────────────────────────────────────────────────────────────

  describe("every cheating method gets the expected result", () => {
    const phone = g1.phone;
    const evt = (p: Partial<GuardEventPayload> = {}) =>
      phone.event({ type: "CLOCK_IN", assignmentId: g1.assignmentId, ...p });

    it("honest clock-in at the site → accepted", async () => {
      expect(await clock(phone, phone.signed(evt()))).toMatchObject({
        status: "accepted",
        reasons: [],
      });
      expect((await assignment(g1.assignmentId)).status).toBe("on_duty");
    });

    it("fake GPS app → rejected, and the managers are alerted", async () => {
      const e = evt({ location: { ...phone.at(SITE), mocked: true } });
      mockEventId = e.id;
      expect(await clock(phone, phone.signed(e))).toMatchObject({
        status: "rejected",
        reasons: ["MOCK_LOCATION"],
      });
      // Phase 7: a "fake GPS" alert with its own ladder (supervisors of the site, then managers).
      const list = await api.get(owner, "/v1/alerts?kind=fake_gps").expect(200);
      expect(list.body).toHaveLength(1);
      expect(list.body[0]).toMatchObject({
        kind: "fake_gps",
        priority: "high",
        guardId: g1.id,
        siteId: siteA,
        data: { source: "clock", count: 1 },
      });
    });

    it("event signed by another phone → rejected", async () => {
      const other = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      const r = await clock(phone, phone.signed(evt(), other.privateKey));
      expect(r).toMatchObject({ status: "rejected", reasons: ["BAD_SIGNATURE"] });
    });

    it("phone clock moved forward 10 minutes → flagged", async () => {
      const e = evt({ clientTime: new Date(Date.now() + 10 * 60_000).toISOString() });
      const r = await clock(phone, phone.signed(e));
      expect(r).toMatchObject({ status: "flagged", reasons: ["CLOCK_TAMPERED"] });
      tamperedId = r.id;
    });

    it("outside the site boundary → flagged", async () => {
      const r = await clock(phone, phone.signed(evt({ location: phone.at(NEAR_OUTSIDE) })));
      expect(r).toMatchObject({ status: "flagged", reasons: ["OUTSIDE_BOUNDARY"] });
    });

    it("QR poster only (no GPS) with a selfie → flagged QR_ONLY, never accepted alone", async () => {
      const selfie = await selfieFor(phone, g1.id);
      const r = await clock(
        phone,
        phone.signed(evt({ location: null, qr: { code: qrA }, selfie })),
      );
      expect(r).toMatchObject({ status: "flagged", reasons: ["QR_ONLY"] });
      const [row] = await withTenant(stack.appDb, tenantId, (tx) =>
        tx.select().from(schema.attendanceEvents).where(eq(schema.attendanceEvents.id, r.id)),
      );
      expect(row!.qrResult).toBe("valid");
      expect(row!.qrCheckpointId).toBeTruthy();
    });

    it("QR poster only without a selfie → also SELFIE_MISSING (QR always needs the selfie)", async () => {
      const r = await clock(phone, phone.signed(evt({ location: null, qr: { code: qrA } })));
      expect(r.status).toBe("flagged");
      expect([...r.reasons].sort()).toEqual(["QR_ONLY", "SELFIE_MISSING"]);
    });

    it("weak GPS + a valid QR scan + selfie → QR_ONLY instead of POOR_ACCURACY", async () => {
      const selfie = await selfieFor(phone, g1.id);
      const e = evt({ location: phone.at(SITE, 300), qr: { code: qrA }, selfie });
      expect(await clock(phone, phone.signed(e))).toMatchObject({
        status: "flagged",
        reasons: ["QR_ONLY"],
      });
    });

    it("an unknown QR code, or another site's poster → flagged", async () => {
      const fakeCode = `${CHECKPOINT_QR_PREFIX}NOTAREALTAG12345`;
      const fake = await clock(
        phone,
        phone.signed(evt({ qr: { code: fakeCode }, selfie: await selfieFor(phone, g1.id) })),
      );
      expect(fake).toMatchObject({ status: "flagged", reasons: ["QR_INVALID"] });
      const wrong = await clock(
        phone,
        phone.signed(evt({ qr: { code: qrB }, selfie: await selfieFor(phone, g1.id) })),
      );
      expect(wrong).toMatchObject({ status: "flagged", reasons: ["QR_WRONG_SITE"] });
    });

    it("Maximum strictness: no QR scan → flagged QR_MISSING; scan + selfie → accepted", async () => {
      await settings((s) => {
        s.strictness = "maximum";
      });
      try {
        const today = await asPhone(phone, "get", "/v1/me/today").expect(200);
        expect(today.body.qrRequired).toBe(true);
        const missing = await clock(
          phone,
          phone.signed(evt({ selfie: await selfieFor(phone, g1.id) })),
        );
        expect(missing).toMatchObject({ status: "flagged", reasons: ["QR_MISSING"] });
        const ok = await clock(
          phone,
          phone.signed(evt({ qr: { code: qrA }, selfie: await selfieFor(phone, g1.id) })),
        );
        expect(ok).toMatchObject({ status: "accepted", reasons: [] });
      } finally {
        await settings((s) => {
          s.strictness = "standard";
        });
      }
    });

    it("offline on the same boot → accepted with the real (earlier) time", async () => {
      const e = evt({
        offline: true,
        // Made 20 minutes ago: the phone's own clock said so too.
        clientTime: new Date(Date.now() - 20 * 60_000).toISOString(),
        clock: { bootId: phone.bootId, elapsedMs: phone.elapsedMs - 20 * 60_000 },
      });
      const before = Date.now();
      const r = await clock(phone, phone.signed(e));
      expect(r).toMatchObject({ status: "accepted", reasons: [] });
      expect(Math.abs(new Date(r.trustedTime).getTime() - (before - 20 * 60_000))).toBeLessThan(
        5_000,
      );
    });

    it("offline after a restart with no anchor and no GPS time → flagged TIME_UNVERIFIED", async () => {
      const e = evt({
        offline: true,
        clock: { bootId: "boot-unknown", elapsedMs: 1_000 },
        location: { ...phone.at(SITE), fixTime: null },
      });
      expect(await clock(phone, phone.signed(e))).toMatchObject({
        status: "flagged",
        reasons: ["TIME_UNVERIFIED"],
      });
    });

    it("a phone that failed the integrity check → rejected", async () => {
      const set = (status: string) =>
        stack.admin.query("update devices set attestation_status = $1 where id = $2", [
          status,
          phone.deviceId,
        ]);
      await set("failed");
      try {
        expect(await clock(phone, phone.signed(evt()))).toMatchObject({
          status: "rejected",
          reasons: ["INTEGRITY_FAILED"],
        });
      } finally {
        await set("unchecked");
      }
    });

    it("teleporting 100 km in seconds → flagged IMPOSSIBLE_TRAVEL (last: it leaves a far point)", async () => {
      const r = await clock(phone, phone.signed(evt({ location: phone.at(FAR_AWAY) })));
      expect(r.status).toBe("flagged");
      expect(r.reasons).toContain("IMPOSSIBLE_TRAVEL");
    });
  });

  // ── phone integrity check flow (STUB until Google is set up) ─────────────────────────────────────

  it("integrity check: one-time nonce; the STUB records 'could not check' and never blocks", async () => {
    const p = g2.phone;
    const n = await asPhone(p, "post", "/v1/me/integrity/nonce").expect(200);
    expect(n.body.stub).toBe(true);
    expect(n.body.nonce).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    const report = (body: object) => asPhone(p, "post", "/v1/me/integrity", body);
    await report({ outcome: "token", nonce: "x".repeat(43), token: "some-token-value" }).expect(
      400,
    );
    const ok = await report({
      outcome: "token",
      nonce: n.body.nonce,
      token: "some-token-value",
    }).expect(200);
    expect(ok.body).toMatchObject({ status: "unchecked", stub: true });
    // A nonce works once.
    await report({ outcome: "token", nonce: n.body.nonce, token: "some-token-value" }).expect(400);
    // "Could not check" on the phone is recorded; the status doesn't change.
    const un = await report({ outcome: "unavailable", error: "PLAY_STORE_NOT_FOUND" }).expect(200);
    expect(un.body.status).toBe("unchecked");
    const [d] = await withTenant(stack.appDb, tenantId, (tx) =>
      tx.select().from(schema.devices).where(eq(schema.devices.id, p.deviceId)),
    );
    expect(d!.attestationDetail).toMatchObject({ couldNotCheck: "PLAY_STORE_NOT_FOUND" });
  });

  // ── Needs checking, reviews and corrections ─────────────────────────────────────────────────────

  describe("needs checking, reviews and corrections", () => {
    const phone = g2.phone;
    let outsideId = "";
    const ids = (body: { events: { id: string }[] }) => body.events.map((e) => e.id);

    it("a flagged clock-in counts for now: the guard is on duty", async () => {
      const e = phone.event({
        type: "CLOCK_IN",
        assignmentId: g2.assignmentId,
        location: phone.at(NEAR_OUTSIDE),
      });
      const r = await clock(phone, phone.signed(e));
      expect(r.status).toBe("flagged");
      outsideId = r.id;
      expect((await assignment(g2.assignmentId)).status).toBe("on_duty");
    });

    it("the queue lists flagged clock-ins (not refused ones), only to the right people", async () => {
      const q = await api.get(owner, "/v1/review-queue").expect(200);
      expect(ids(q.body)).toContain(outsideId);
      expect(ids(q.body)).toContain(tamperedId);
      expect(ids(q.body)).not.toContain(mockEventId);
      const count = await api.get(owner, "/v1/review-queue/count").expect(200);
      expect(count.body.events).toBe(q.body.events.length);

      const a = await api.get(supA, "/v1/review-queue").expect(200);
      expect(ids(a.body)).toContain(outsideId);
      const b = await api.get(supB, "/v1/review-queue").expect(200);
      expect(b.body.events).toHaveLength(0);
      await api.get(supB, `/v1/attendance/events/${outsideId}`).expect(404);

      const byReason = await api.get(owner, "/v1/review-queue?reason=CLOCK_TAMPERED").expect(200);
      expect(byReason.body.events.length).toBeGreaterThan(0);
      for (const e of byReason.body.events as { reasons: string[] }[])
        expect(e.reasons).toContain("CLOCK_TAMPERED");
    });

    it("detail shows the reasons, the boundary, the guard's position and the distance", async () => {
      const d = await api.get(supA, `/v1/attendance/events/${outsideId}`).expect(200);
      expect(d.body.reasons).toEqual(["OUTSIDE_BOUNDARY"]);
      expect(d.body.boundary.type).toBe("Polygon");
      expect(d.body.location[0]).toBeCloseTo(NEAR_OUTSIDE[0], 4);
      expect(d.body.distanceM).toBeGreaterThan(400);
      expect(d.body.shift.startAt).toBeTruthy();
      expect(d.body.guardName).toBe("Fatmata Bangura");
    });

    it("rejecting needs a reason; a rejected clock-in no longer counts", async () => {
      const url = `/v1/attendance/events/${outsideId}/review`;
      await api.send(supA, "post", url, { outcome: "rejected" }).expect(400);
      await api
        .send(supA, "post", url, { outcome: "rejected", note: "She was at home, not at the gate" })
        .expect(200);
      expect((await assignment(g2.assignmentId)).status).toBe("scheduled");
      const q = await api.get(owner, "/v1/review-queue").expect(200);
      expect(ids(q.body)).not.toContain(outsideId);
      const d = await api.get(owner, `/v1/attendance/events/${outsideId}`).expect(200);
      expect(d.body.reviews[0]).toMatchObject({
        outcome: "rejected",
        reviewerName: "Supervisor Port",
      });
    });

    it("a refused (hard-rejected) event can't be 'approved' — Fix times is the way", async () => {
      await api
        .send(owner, "post", `/v1/attendance/events/${mockEventId}/review`, { outcome: "approved" })
        .expect(409);
    });

    it("supervisors can't change times; owners can, with a reason; both times stay visible", async () => {
      const a = await assignment(g2.assignmentId);
      const url = `/v1/assignments/${g2.assignmentId}/corrections`;
      const setIn = {
        kind: "set_in",
        time: new Date(a.startAt.getTime() + 2 * 60_000).toISOString(),
        reason: "Phone battery was dead",
      };
      await api.send(supA, "post", url, setIn).expect(403);
      await api.send(owner, "post", url, { ...setIn, reason: "" }).expect(400);
      await api
        .send(owner, "post", url, {
          ...setIn,
          time: new Date(a.startAt.getTime() - 3 * 86_400_000).toISOString(),
        })
        .expect(400);
      await api.send(owner, "post", url, setIn).expect(201);

      const after = await assignment(g2.assignmentId);
      expect(after.status).toBe("on_duty");
      expect(after.lateMinutes).toBe(0);
      const d = await api.get(supA, `/v1/assignments/${g2.assignmentId}/attendance`).expect(200);
      expect(d.body.clockIn).toMatchObject({ source: "correction", time: setIn.time });
      expect(d.body.corrected).toBe(true);
      expect(d.body.original.clockIn).toBeNull(); // the only clock-in was rejected
      expect(d.body.corrections[0]).toMatchObject({
        kind: "set_in",
        reason: "Phone battery was dead",
      });
      expect(d.body.events.find((e: { id: string }) => e.id === outsideId).review).toBe("rejected");

      // Add a missed clock-out, then take it back.
      await api
        .send(owner, "post", url, {
          kind: "set_out",
          time: new Date(Date.now() - 60_000).toISOString(),
          reason: "Forgot to clock out",
        })
        .expect(201);
      expect((await assignment(g2.assignmentId)).status).toBe("completed");
      await api
        .send(owner, "post", url, { kind: "clear_out", reason: "Entered by mistake" })
        .expect(201);
      expect((await assignment(g2.assignmentId)).status).toBe("on_duty");

      const audit = await withTenant(stack.appDb, tenantId, (tx) =>
        tx
          .select()
          .from(schema.auditLogs)
          .where(eq(schema.auditLogs.action, "attendance.corrected")),
      );
      expect(audit).toHaveLength(3);
      expect(audit[0]!.data).toMatchObject({ reason: expect.any(String), before: {}, after: {} });
    });

    it("bulk approve touches only clock-ins still waiting", async () => {
      const weak = (acc: number) =>
        phone.event({
          type: "CLOCK_IN",
          assignmentId: g2.assignmentId,
          location: phone.at(SITE, acc),
        });
      const w1 = (await clock(phone, phone.signed(weak(120)))).id;
      const w2 = (await clock(phone, phone.signed(weak(130)))).id;
      const r = await api
        .send(supA, "post", "/v1/attendance/reviews", { eventIds: [w1, w2, outsideId] })
        .expect(200);
      expect(r.body).toEqual({ approved: 2, skipped: 1 });
      const again = await api
        .send(supA, "post", "/v1/attendance/reviews", { eventIds: [w1, w2] })
        .expect(200);
      expect(again.body).toEqual({ approved: 0, skipped: 2 });
    });

    it("random checks send a share of clean clock-ins to a person (100% here)", async () => {
      await settings((s) => {
        s.attendance!.reviewSamplePercent = 100;
      });
      try {
        const e = phone.event({ type: "CLOCK_OUT", assignmentId: g2.assignmentId });
        const r = await clock(phone, phone.signed(e));
        expect(r.status).toBe("accepted");
        const q = await api.get(owner, "/v1/review-queue?kind=sampled").expect(200);
        expect(ids(q.body)).toContain(r.id);
      } finally {
        await settings((s) => {
          s.attendance!.reviewSamplePercent = 0;
        });
      }
    });
  });

  // ── registered face photo ───────────────────────────────────────────────────────────────────────

  describe("registered face photo", () => {
    const phone = g2.phone;

    it("the guard sends it; it is cleaned (no EXIF) and waits for a manager", async () => {
      const today0 = await asPhone(phone, "get", "/v1/me/today").expect(200);
      expect(today0.body.referencePhoto).toBe("none");
      const photo = await uploadPhoto(phone, g2.id, true);
      await asPhone(phone, "post", "/v1/me/reference-photo", {
        ...photo,
        sha256: "0".repeat(64),
      }).expect(400);
      await asPhone(phone, "post", "/v1/me/reference-photo", photo).expect(200);
      const today = await asPhone(phone, "get", "/v1/me/today").expect(200);
      expect(today.body.referencePhoto).toBe("pending");

      const job = queue.referencePhotos.find((j) => j.photoId === photo.photoId)!;
      expect(job).toMatchObject({ tenantId, guardId: g2.id });
      expect(await processReferencePhoto(store, job)).toBe("saved");
      const saved = await storage.get(faceKey(tenantId, g2.id, photo.photoId));
      const meta = await sharp(Buffer.from(saved!)).metadata();
      expect(meta.exif).toBeUndefined();
      expect(meta.width).toBeLessThanOrEqual(640);
      expect(await processReferencePhoto(store, job)).toBe("already_done");

      const q = await api.get(supA, "/v1/review-queue").expect(200);
      expect(q.body.referencePhotos.map((r: { guardId: string }) => r.guardId)).toContain(g2.id);
      const b = await api.get(supB, "/v1/review-queue").expect(200);
      expect(b.body.referencePhotos).toHaveLength(0);
    });

    it("approving makes it the registered photo", async () => {
      await api
        .send(supA, "post", `/v1/staff/${g2.id}/reference-photo/review`, { outcome: "approved" })
        .expect(200);
      const r = await api.get(owner, `/v1/staff/${g2.id}/reference-photo`).expect(200);
      expect(r.body.status).toBe("approved");
      expect(r.body.approved.status).toBe("kept");
      expect(r.body.pending).toBeNull();
      const today = await asPhone(phone, "get", "/v1/me/today").expect(200);
      expect(today.body.referencePhoto).toBe("approved");
    });

    it("rejecting (with a reason) asks the guard for a new one; the approved photo stays", async () => {
      const photo = await uploadPhoto(phone, g2.id);
      await asPhone(phone, "post", "/v1/me/reference-photo", photo).expect(200);
      const url = `/v1/staff/${g2.id}/reference-photo/review`;
      await api.send(owner, "post", url, { outcome: "rejected" }).expect(400);
      push.sent.length = 0;
      await api
        .send(owner, "post", url, { outcome: "rejected", note: "Face is too dark" })
        .expect(200);
      expect(push.sent.find((m) => m.kind === "reference_photo")?.userIds).toEqual([g2.id]);
      const r = await api.get(owner, `/v1/staff/${g2.id}/reference-photo`).expect(200);
      expect(r.body.status).toBe("rejected");
      expect(r.body.approved.status).toBe("kept");
      const today = await asPhone(phone, "get", "/v1/me/today").expect(200);
      expect(today.body.referencePhoto).toBe("rejected");
      await api.send(owner, "post", url, { outcome: "approved" }).expect(409);
    });

    it("the clock-in check shows the registered photo beside the clock-in photo", async () => {
      const e = phone.event({
        type: "CLOCK_IN",
        assignmentId: g2.assignmentId,
        location: phone.at(SITE, 150),
      });
      const r = await clock(phone, phone.signed(e));
      const d = await api.get(owner, `/v1/attendance/events/${r.id}`).expect(200);
      expect(d.body.referencePhoto.status).toBe("kept");
      expect(d.body.referencePhotoStatus).toBe("rejected"); // the newest one was turned down
    });

    it("photos of guards who left more than 30 days ago are deleted at night", async () => {
      const [u] = await withTenant(stack.appDb, tenantId, (tx) =>
        tx.select().from(schema.users).where(eq(schema.users.id, g2.id)),
      );
      const key = u!.referencePhotoKey!;
      expect(await storage.get(key)).not.toBeNull();
      await stack.admin.query(
        "update users set employment_end = (now() - interval '40 days')::date where id = $1",
        [g2.id],
      );
      const r = await purgeLeftGuardPhotos(stack.platformDb, stack.appDb, store);
      expect(r.failedTenants).toEqual([]);
      expect(r.deleted).toBeGreaterThanOrEqual(1);
      expect(await storage.get(key)).toBeNull();
      const [after] = await withTenant(stack.appDb, tenantId, (tx) =>
        tx.select().from(schema.users).where(eq(schema.users.id, g2.id)),
      );
      expect(after).toMatchObject({ referencePhotoKey: null, referencePhotoStatus: "none" });
    });
  });
});
