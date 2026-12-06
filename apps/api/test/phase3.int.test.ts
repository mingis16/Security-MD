/**
 * Phase 3 (spec §18): the guard app's server side, end to end through the real HTTP API on real
 * Postgres + Redis — activation with a hardware key, signed clock in/out, idempotent offline queue,
 * trusted time (same boot, after a restart, GNSS, unverified), boundary/mock/signature checks, selfies
 * (upload, hash check, stamping, retention clean-up), SOS, Help, force update and the admin views.
 *
 * Needs Docker. In CI (CI=true) a missing Docker is a hard failure; locally it skips with a warning.
 */
import { createHash, generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import {
  type ObjectStore,
  purgeOldSelfies,
  schema,
  selfieKeys,
  stampSelfie,
  withTenant,
} from "@guardops/db";
import { circlePolygon, type GuardEventPayload, localDateOf } from "@guardops/shared";
import { eq, isNotNull } from "drizzle-orm";
import sharp from "sharp";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ENV, type Env } from "../src/config/env.js";
import { JobQueue, type MemoryJobQueue } from "../src/queue/job-queue.js";
import { type MemoryStorage, Storage } from "../src/storage/storage.js";
import { type Actor, client, dockerAvailable, type Stack, startStack } from "./support/harness.js";

const hasDocker = dockerAvailable();
if (!hasDocker) {
  if (process.env.CI) throw new Error("Docker is required for integration tests in CI.");
  console.warn(
    "\n⚠️  SKIPPING Phase 3 API integration tests: Docker is not available on this machine.\n",
  );
}

const TZ = "Africa/Freetown"; // UTC+0, so local times below are UTC times too.
const SITE: [number, number] = [-13.2317, 8.4657];
const APP_VERSION = "1.0.0";

/** A phone: its hardware-like key pair, boot counter and monotonic clock. */
class Phone {
  readonly keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  bootId = "boot-1";
  /** "Time since switch-on" — we move it forward by hand. */
  elapsedMs = 50_000_000; // ~14 h since switch-on
  deviceId = "";
  tenantId = "";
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
      location: { lat: SITE[1], lon: SITE[0], accuracyM: 12, fixTime: Date.now(), mocked: false },
      selfie: null,
      offline: false,
      appVersion: APP_VERSION,
      ...p,
    };
  }

  signed(e: GuardEventPayload, key: KeyObject = this.keys.privateKey) {
    const payload = JSON.stringify(e);
    return { payload, signature: sign("sha256", Buffer.from(payload), key).toString("base64") };
  }
}

describe.skipIf(!hasDocker)("Phase 3 end to end (real DB + Redis)", () => {
  let stack: Stack;
  let api: ReturnType<typeof client>;
  let owner: Actor;
  let tenantId = "";
  let siteId = "";
  let guardId = "";
  let shiftA = { shiftId: "", assignmentId: "" };
  let shiftB = { shiftId: "", assignmentId: "" };
  const phone = new Phone();
  let storage: MemoryStorage;
  let queue: MemoryJobQueue;
  let store: ObjectStore;

  const http = () => stack.http;
  const asPhone = (p: Phone, method: "get" | "post", url: string, body?: object) => {
    const r = request(http())
      [method](url)
      .set("authorization", `Bearer ${p.token}`)
      .set("x-app-version", APP_VERSION);
    return body ? r.send(body) : r;
  };
  const clock = (p: Phone, events: { payload: string; signature: string }[]) =>
    asPhone(p, "post", "/v1/me/clock", {
      clock: { bootId: p.bootId, elapsedMs: p.elapsedMs },
      events,
    }).expect(200);
  const assignment = (id: string) =>
    withTenant(stack.appDb, tenantId, async (tx) => {
      const [a] = await tx
        .select()
        .from(schema.shiftAssignments)
        .where(eq(schema.shiftAssignments.id, id));
      return a!;
    });
  const eventRow = (id: string) =>
    withTenant(stack.appDb, tenantId, async (tx) => {
      const rows = await tx
        .select()
        .from(schema.attendanceEvents)
        .where(eq(schema.attendanceEvents.id, id));
      return rows;
    });

  async function activate(p: Phone, withKey = true) {
    const code = await api.send(owner, "post", `/v1/staff/${guardId}/activation-code`).expect(201);
    const r = await request(http())
      .post("/v1/auth/guard/activate")
      .set("x-app-version", APP_VERSION)
      .send({
        code: code.body.code,
        pin: "2468",
        device: {
          platform: "android",
          model: "Tecno Spark",
          appVersion: APP_VERSION,
          ...(withKey && { publicKey: p.publicKey }),
        },
        photoConsentVersion: 1,
      })
      .expect(200);
    p.deviceId = r.body.deviceId;
    p.tenantId = r.body.tenantId;
    p.token = r.body.accessToken;
  }

  beforeAll(async () => {
    stack = await startStack();
    api = client(stack);
    storage = stack.app.get(Storage) as MemoryStorage;
    queue = stack.app.get(JobQueue) as MemoryJobQueue;
    store = {
      get: (k) => storage.get(k),
      put: (k, b, t) => storage.put(k, b, t),
      delete: (k) => storage.delete(k),
    };
    ({ tenantId, owner } = await api.newCompany("Lion Mountain Security", "owner@lms.test"));

    const site = await api
      .send(owner, "post", "/v1/sites", {
        name: "Central Bank",
        address: "Siaka Stevens St",
        boundary: circlePolygon(SITE, 80),
        radiusM: 80,
      })
      .expect(201);
    siteId = site.body.id;
    const g = await api
      .send(owner, "post", "/v1/staff", {
        fullName: "Mohamed Kamara",
        badgeNumber: "LMS-001",
        phone: "+232 76 111111",
        homeSiteId: siteId,
      })
      .expect(201);
    guardId = g.body.id;

    // Shift A started 10 minutes ago (8 h); shift B starts when A ends (a double shift).
    const start = new Date(Date.now() - 10 * 60_000);
    const hhmm = start.toISOString().slice(11, 16);
    const a = await api
      .send(owner, "post", "/v1/shifts", {
        siteId,
        date: localDateOf(start, TZ),
        startTime: hhmm,
        durationMinutes: 480,
      })
      .expect(201);
    const asgA = await api
      .send(owner, "post", `/v1/shifts/${a.body.id}/assignments`, { guardId, confirm: true })
      .expect(200);
    shiftA = { shiftId: a.body.id, assignmentId: asgA.body.assignmentId };
    const bStart = new Date(start.getTime() + 480 * 60_000);
    const b = await api
      .send(owner, "post", "/v1/shifts", {
        siteId,
        date: localDateOf(bStart, TZ),
        startTime: bStart.toISOString().slice(11, 16),
        durationMinutes: 240,
      })
      .expect(201);
    const asgB = await api
      .send(owner, "post", `/v1/shifts/${b.body.id}/assignments`, { guardId, confirm: true })
      .expect(200);
    shiftB = { shiftId: b.body.id, assignmentId: asgB.body.assignmentId };
    expect(shiftA.assignmentId).toBeTruthy();
    expect(shiftB.assignmentId).toBeTruthy();
  }, 600_000);

  afterAll(async () => {
    await stack?.stop();
  });

  it("activation binds the phone's hardware key and records photo consent", async () => {
    // A key that isn't EC P-256 is refused.
    const code = await api.send(owner, "post", `/v1/staff/${guardId}/activation-code`).expect(201);
    const rsa = generateKeyPairSync("rsa", { modulusLength: 1024 });
    await request(http())
      .post("/v1/auth/guard/activate")
      .send({
        code: code.body.code,
        pin: "2468",
        device: {
          platform: "android",
          publicKey: (rsa.publicKey.export({ type: "spki", format: "der" }) as Buffer).toString(
            "base64",
          ),
        },
      })
      .expect(400);

    await activate(phone);
    const [d] = await withTenant(stack.appDb, tenantId, (tx) =>
      tx.select().from(schema.devices).where(eq(schema.devices.id, phone.deviceId)),
    );
    expect(d!.publicKey).toBe(phone.publicKey);
    const [u] = await withTenant(stack.appDb, tenantId, (tx) =>
      tx.select().from(schema.users).where(eq(schema.users.id, guardId)),
    );
    expect(u!.photoConsentVersion).toBe(1);
    expect(u!.photoConsentAt).toBeInstanceOf(Date);
  });

  it("today shows the current shift with the site boundary, branding and rules", async () => {
    const r = await asPhone(phone, "get", "/v1/me/today").expect(200);
    expect(r.body.company.name).toBe("Lion Mountain Security");
    expect(r.body.guard.fullName).toBe("Mohamed Kamara");
    expect(r.body.strictness).toBe("standard");
    expect(r.body.selfieRequired).toBe(false);
    expect(r.body.boundaryBufferM).toBe(100);
    expect(r.body.current.assignmentId).toBe(shiftA.assignmentId);
    expect(r.body.current.site.boundary.type).toBe("Polygon");
    expect(r.body.current.site.center[0]).toBeCloseTo(SITE[0], 4);
    expect(r.body.current.site.accuracyThresholdM).toBe(50);
    expect(r.body.next.map((c: { assignmentId: string }) => c.assignmentId)).toContain(
      shiftB.assignmentId,
    );
  });

  it("clocks in online at the site: accepted, server time, guard on duty", async () => {
    const e = phone.event({ type: "CLOCK_IN", assignmentId: shiftA.assignmentId });
    const r = await clock(phone, [phone.signed(e)]);
    expect(r.body.results).toEqual([
      { id: e.id, status: "accepted", reasons: [], trustedTime: expect.any(String) },
    ]);
    const [row] = await eventRow(e.id);
    expect(row!.timeSource).toBe("server");
    expect(row!.signatureValid).toBe(true);
    expect(row!.distanceM).toBe(0);
    expect(row!.decision).toBe("accepted");
    expect(row!.livenessResult).toBe("not_required");
    const a = await assignment(shiftA.assignmentId);
    expect(a.status).toBe("on_duty");
    expect(a.lateMinutes).toBe(10); // 10 min after start, past the 5 min "late" line

    // Sending the same event again stores nothing new (the offline queue retries until it hears back).
    const again = await clock(phone, [phone.signed(e)]);
    expect(again.body.results[0].status).toBe("duplicate");
    expect(await eventRow(e.id)).toHaveLength(1);
  });

  it("hard-rejects a bad signature and a fake GPS location, and flags far-away clock-ins", async () => {
    const forged = phone.event({ type: "CLOCK_OUT", assignmentId: shiftA.assignmentId });
    const otherKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
    const mocked = phone.event({
      type: "CLOCK_IN",
      assignmentId: shiftA.assignmentId,
      location: { lat: SITE[1], lon: SITE[0], accuracyM: 5, fixTime: Date.now(), mocked: true },
    });
    const far = phone.event({
      type: "CLOCK_IN",
      assignmentId: shiftA.assignmentId,
      location: {
        lat: SITE[1] + 0.01, // ~1.1 km north
        lon: SITE[0],
        accuracyM: 90,
        fixTime: Date.now(),
        mocked: false,
      },
    });
    const r = await clock(phone, [
      phone.signed(forged, otherKey),
      phone.signed(mocked),
      phone.signed(far),
      { payload: "not json", signature: "AA==" },
    ]);
    const [a, b, c, d] = r.body.results;
    expect(a).toMatchObject({ status: "rejected", reasons: ["BAD_SIGNATURE"] });
    expect(b).toMatchObject({ status: "rejected", reasons: ["MOCK_LOCATION"] });
    expect(c.status).toBe("flagged");
    expect(c.reasons).toEqual(expect.arrayContaining(["OUTSIDE_BOUNDARY", "POOR_ACCURACY"]));
    expect(d).toMatchObject({ status: "invalid", id: null });
    const [farRow] = await eventRow(far.id);
    expect(farRow!.distanceM).toBeGreaterThan(900);
    // The forged clock-out was stored as evidence but did not end the shift.
    expect((await eventRow(forged.id))[0]!.signatureValid).toBe(false);
    expect((await assignment(shiftA.assignmentId)).status).toBe("on_duty");
  });

  it("dates offline events with the phone's monotonic clock, even after a restart", async () => {
    // 1) Offline 3 hours ago, same boot, phone clock 10 minutes wrong ⇒ dated correctly + CLOCK_TAMPERED.
    const threeHoursAgo = phone.event({
      type: "SOS",
      clock: { bootId: phone.bootId, elapsedMs: phone.elapsedMs - 3 * 3600_000 },
      clientTime: new Date(Date.now() - 3 * 3600_000 + 10 * 60_000).toISOString(),
      offline: true,
      location: null,
    });
    const r1 = await clock(phone, [phone.signed(threeHoursAgo)]);
    expect(r1.body.results[0].reasons).toContain("CLOCK_TAMPERED");
    const [row1] = await eventRow(threeHoursAgo.id);
    expect(row1!.timeSource).toBe("monotonic_anchor");
    expect(row1!.wasOffline).toBe(true);
    expect(Math.abs(row1!.trustedTime.getTime() - (Date.now() - 3 * 3600_000))).toBeLessThan(
      15_000,
    );

    // 2) Every sync stores an anchor for the current boot. Pretend the last sync was 30 min ago,
    //    then an event happened offline 10 min after it, then the phone restarted.
    await stack.admin.query(
      `update device_time_anchors set server_time = server_time - interval '30 minutes'
       where device_id = $1 and boot_id = 'boot-1'`,
      [phone.deviceId],
    );
    const {
      rows: [anchor],
    } = await stack.admin.query<{ server_time: Date; elapsed_ms: string }>(
      `select server_time, elapsed_ms from device_time_anchors where device_id = $1 and boot_id = 'boot-1'`,
      [phone.deviceId],
    );
    const beforeRestart = phone.event({
      type: "SOS",
      clock: { bootId: "boot-1", elapsedMs: Number(anchor!.elapsed_ms) + 10 * 60_000 },
      clientTime: new Date(anchor!.server_time.getTime() + 10 * 60_000).toISOString(),
      offline: true,
      location: null,
    });
    phone.bootId = "boot-2";
    phone.elapsedMs = 90_000;
    const r2 = await clock(phone, [phone.signed(beforeRestart)]);
    expect(r2.body.results[0].status).toBe("accepted");
    const [row2] = await eventRow(beforeRestart.id);
    expect(row2!.timeSource).toBe("monotonic_anchor");
    expect(row2!.trustedTime.getTime()).toBe(anchor!.server_time.getTime() + 10 * 60_000);

    // 3) Unknown earlier boot with a GNSS fix ⇒ GNSS time; without one ⇒ unverified and flagged.
    const fix = Date.now() - 20 * 60_000;
    const gnss = phone.event({
      type: "SOS",
      clock: { bootId: "boot-0", elapsedMs: 1000 },
      clientTime: new Date(fix).toISOString(),
      location: { lat: SITE[1], lon: SITE[0], accuracyM: 8, fixTime: fix, mocked: false },
      offline: true,
    });
    const blind = phone.event({
      type: "SOS",
      clock: { bootId: "boot-00", elapsedMs: 1000 },
      location: null,
      offline: true,
    });
    const r3 = await clock(phone, [phone.signed(gnss), phone.signed(blind)]);
    expect(r3.body.results[0].status).toBe("accepted");
    expect((await eventRow(gnss.id))[0]!.timeSource).toBe("gnss");
    expect(r3.body.results[1]).toMatchObject({ status: "flagged", reasons: ["TIME_UNVERIFIED"] });
  });

  it("SOS raises an alert, its first ladder step is queued at once, and it shows on the admin home list", async () => {
    // Earlier tests pressed SOS too (time checks): close those first, as a supervisor would.
    for (const old of (await api.get(owner, "/v1/alerts?kind=sos").expect(200)).body)
      await api.send(owner, "post", `/v1/alerts/${old.id}/resolve`, { note: "test" }).expect(200);
    queue.notify.length = 0;
    const e = phone.event({ type: "SOS" });
    await clock(phone, [phone.signed(e)]);
    const alerts = await api.get(owner, "/v1/alerts?kind=sos").expect(200);
    expect(alerts.body).toHaveLength(1);
    expect(alerts.body[0]).toMatchObject({ kind: "sos", priority: "high", status: "open" });
    // Phase 7: not a log line any more — the worker's notify queue runs the SOS ladder now.
    expect(queue.notify).toEqual([
      {
        job: { type: "alert_now", tenantId: expect.any(String), alertId: alerts.body[0].id },
        jobId: `sos-${alerts.body[0].id}`,
      },
    ]);
    const list = await api.get(owner, "/v1/attendance/sos").expect(200);
    expect(list.body[0]).toMatchObject({ id: e.id, guardName: "Mohamed Kamara" });
    expect(list.body[0].location[0]).toBeCloseTo(SITE[0], 4);
    // A second press while the first is open joins it (no second ladder).
    await clock(phone, [phone.signed(phone.event({ type: "SOS" }))]);
    expect((await api.get(owner, "/v1/alerts?kind=sos").expect(200)).body).toHaveLength(1);
    expect(queue.notify).toHaveLength(1);
  });

  it("strict mode: a live selfie is uploaded, checked by hash, stamped, and clock-out completes", async () => {
    const company = await api.get(owner, "/v1/company").expect(200);
    await api
      .send(owner, "put", "/v1/company/settings", {
        ...company.body.settings,
        strictness: "strict",
      })
      .expect(200);

    // Without a selfie ⇒ flagged.
    const noSelfie = phone.event({ type: "CLOCK_IN", assignmentId: shiftA.assignmentId });
    const r0 = await clock(phone, [phone.signed(noSelfie)]);
    expect(r0.body.results[0]).toMatchObject({ status: "flagged", reasons: ["SELFIE_MISSING"] });

    // A JPEG with EXIF data (as a phone camera makes), 800 px wide.
    const jpeg = await sharp({
      create: { width: 800, height: 1000, channels: 3, background: "#7a8a99" },
    })
      .withExif({ IFD0: { Make: "Tecno", Model: "Spark 10" } })
      .jpeg()
      .toBuffer();
    expect((await sharp(jpeg).metadata()).exif).toBeDefined();
    const photoId = crypto.randomUUID();
    const sha256 = createHash("sha256").update(jpeg).digest("hex");
    const up = await asPhone(phone, "post", "/v1/me/selfies", { photoId, sha256 }).expect(200);
    expect(up.body.method).toBe("PUT");
    const keys = selfieKeys(tenantId, guardId, photoId);
    expect(up.body.url).toBe(`memory-put://${keys.raw}`);
    await storage.put(keys.raw, new Uint8Array(jpeg), "image/jpeg"); // what the phone's PUT does

    // A swapped photo (hash doesn't match the signed event) is flagged.
    const swapped = phone.event({
      type: "CLOCK_OUT",
      assignmentId: shiftA.assignmentId,
      selfie: { photoId, sha256: "0".repeat(64), challenge: "blink", passed: true },
    });
    const r1 = await clock(phone, [phone.signed(swapped)]);
    expect(r1.body.results[0].reasons).toContain("SELFIE_MISMATCH");
    expect((await assignment(shiftA.assignmentId)).status).toBe("completed"); // flagged still counts

    // Double shift: once A is clocked out, the app's current shift is B (spec §12.1).
    const today = await asPhone(phone, "get", "/v1/me/today").expect(200);
    expect(today.body.selfieRequired).toBe(true);
    expect(today.body.current.assignmentId).toBe(shiftB.assignmentId);

    // Fresh shift state for the real check: put A back on duty via a new clock-in is not possible
    // (completed), so the good selfie goes with shift B's clock-in.
    const good = phone.event({
      type: "CLOCK_IN",
      assignmentId: shiftB.assignmentId,
      selfie: { photoId, sha256, challenge: "turn_left", passed: true },
    });
    const r2 = await clock(phone, [phone.signed(good)]);
    // Shift B starts in ~8 h: more than 1 h early is flagged, but the selfie itself passed.
    expect(r2.body.results[0].reasons).toEqual(["OUTSIDE_SHIFT_TIME"]);
    const [row] = await eventRow(good.id);
    expect(row!.selfieKey).toBe(keys.final);
    expect(row!.livenessResult).toBe("passed");
    expect(queue.selfies).toContainEqual({ tenantId, eventId: good.id });

    // The worker stamps it: resized, watermarked, no EXIF; the raw upload is gone.
    expect(await stampSelfie(stack.appDb, store, { tenantId, eventId: good.id })).toBe("stamped");
    const final = await storage.get(keys.final);
    expect(final).not.toBeNull();
    const meta = await sharp(Buffer.from(final!)).metadata();
    expect(meta.width).toBeLessThanOrEqual(640);
    expect(meta.exif).toBeUndefined();
    expect(await storage.get(keys.raw)).toBeNull();
    // Running the job again is harmless.
    expect(await stampSelfie(stack.appDb, store, { tenantId, eventId: good.id })).toBe(
      "already_done",
    );

    // The same photo can't be used twice.
    const reuse = phone.event({
      type: "CLOCK_OUT",
      assignmentId: shiftB.assignmentId,
      selfie: { photoId, sha256, challenge: "smile", passed: true },
    });
    const r3 = await clock(phone, [phone.signed(reuse)]);
    expect(r3.body.results[0].reasons).toContain("SELFIE_MISSING"); // raw already consumed
  });

  it("the admin sees the guard's clock-ins with selfie and reasons", async () => {
    const r = await api.get(owner, `/v1/staff/${guardId}/attendance`).expect(200);
    expect(r.body.items.length).toBeGreaterThanOrEqual(8);
    const withPhoto = r.body.items.find((i: { selfie: unknown }) => i.selfie);
    expect(withPhoto.selfie).toMatchObject({ status: "kept" });
    expect(withPhoto.selfie.url).toMatch(/^memory:\/\/tenants\//);
    const flagged = r.body.items.find((i: { reasons: string[] }) =>
      i.reasons.includes("OUTSIDE_BOUNDARY"),
    );
    expect(flagged.distanceM).toBeGreaterThan(900);
  });

  it("Help: the home-site supervisor's number, else the company help number", async () => {
    const company = await api.get(owner, "/v1/company").expect(200);
    await api
      .send(owner, "put", "/v1/company/settings", {
        ...company.body.settings,
        attendance: { selfieRetentionDays: 90, helpPhone: "+232 22 000000" },
      })
      .expect(200);
    const none = await asPhone(phone, "get", "/v1/me/help").expect(200);
    expect(none.body).toEqual({ supervisor: null, companyPhone: "+232 22 000000" });

    await api
      .send(owner, "post", "/v1/users/invitations", {
        email: "sup@lms.test",
        fullName: "Fatmata Sesay",
        role: "SUPERVISOR",
      })
      .expect(201);
    await api.acceptInvite("sup@lms.test", "Fatmata Sesay", "supervisor password 1");
    const users = await api.get(owner, "/v1/users").expect(200);
    const sup = (users.body.items ?? users.body).find(
      (u: { email: string }) => u.email === "sup@lms.test",
    );
    await api.send(owner, "put", `/v1/users/${sup.id}/sites`, { siteIds: [siteId] }).expect(200);
    await stack.admin.query(`update users set phone = '+232 77 222222' where id = $1`, [sup.id]);
    const help = await asPhone(phone, "get", "/v1/me/help").expect(200);
    expect(help.body.supervisor).toEqual({ name: "Fatmata Sesay", phone: "+232 77 222222" });
  });

  it("a phone activated without a key can't clock in; a replaced phone's events are rejected", async () => {
    const old = phone;
    const keyless = new Phone();
    await activate(keyless, false);
    const e = keyless.event({ type: "SOS" });
    const r = await clock(keyless, [keyless.signed(e)]);
    expect(r.body.results[0]).toMatchObject({ status: "rejected", reasons: ["DEVICE_NOT_BOUND"] });

    // The first phone's session was revoked when the new phone was activated.
    await asPhone(old, "get", "/v1/me/today").expect(401);
    // An event signed by the old (revoked) phone, carried over by the new session, is rejected.
    await asPhone(old, "post", "/v1/me/clock", {
      clock: { bootId: old.bootId, elapsedMs: old.elapsedMs },
      events: [old.signed(old.event({ type: "SOS" }))],
    }).expect(401);
    const stale = old.event({ type: "SOS" });
    const r2 = await clock(keyless, [old.signed(stale)]);
    expect(r2.body.results[0]).toMatchObject({ status: "rejected", reasons: ["DEVICE_REVOKED"] });
  });

  it("attendance events can't be changed or deleted, even by the app's own database role", async () => {
    await expect(
      withTenant(stack.appDb, tenantId, (tx) =>
        tx.update(schema.attendanceEvents).set({ decision: "accepted" }),
      ),
    ).rejects.toThrow();
    await expect(
      withTenant(stack.appDb, tenantId, (tx) => tx.delete(schema.attendanceEvents)),
    ).rejects.toThrow();
  });

  it("an outdated app is told to update; the minimum version is public", async () => {
    const env = stack.app.get<Env>(ENV);
    const cfg = await request(http()).get("/v1/app/config").expect(200);
    expect(cfg.body.minGuardAppVersion).toBe("0.0.0");
    const before = env.MIN_GUARD_APP_VERSION;
    env.MIN_GUARD_APP_VERSION = "1.2.0";
    try {
      const r = await asPhone(phone, "get", "/v1/me/today").expect(426);
      expect(r.body.code).toBe("APP_UPDATE_REQUIRED");
      await request(http()).post("/v1/auth/guard/login").send({}).expect(426);
      // Admin web routes are not affected.
      await api.get(owner, "/v1/company").expect(200);
    } finally {
      env.MIN_GUARD_APP_VERSION = before;
    }
  });

  it("nightly clean-up deletes selfies past the company's retention and remembers where it got to", async () => {
    const [ev] = await withTenant(stack.appDb, tenantId, (tx) =>
      tx
        .select({ key: schema.attendanceEvents.selfieKey })
        .from(schema.attendanceEvents)
        .where(isNotNull(schema.attendanceEvents.selfieKey)),
    );
    expect(await storage.get(ev!.key!)).not.toBeNull();
    // Tomorrow: nothing is old enough yet.
    const soon = await purgeOldSelfies(stack.platformDb, stack.appDb, store, new Date());
    expect(soon.deleted).toBe(0);
    expect(await storage.get(ev!.key!)).not.toBeNull();
    // In 91 days: gone.
    const later = new Date(Date.now() + 91 * 86_400_000);
    const r = await purgeOldSelfies(stack.platformDb, stack.appDb, store, later);
    expect(r.failedTenants).toEqual([]);
    expect(r.deleted).toBeGreaterThanOrEqual(1);
    expect(await storage.get(ev!.key!)).toBeNull();
    const again = await purgeOldSelfies(stack.platformDb, stack.appDb, store, later);
    expect(again.deleted).toBe(0);
  });
});
