/**
 * Phase 5 (spec §10, §18 "done when"): patrols, end to end through the real HTTP API on real Postgres
 * (Timescale) + Redis. Every tick goes through the same signed-event checks as a clock-in.
 *
 * | Situation                                        | Expected                         |
 * | ------------------------------------------------ | -------------------------------- |
 * | Tick at the site inside the slot window          | accepted, ON_TIME                |
 * | Tick after the grace time                        | accepted, LATE                   |
 * | Tick from outside the site                       | rejected OUTSIDE_BOUNDARY (kept) |
 * | Tick before the first slot opens                 | rejected OUTSIDE_SLOT            |
 * | Second tick in the same slot / same event again  | duplicate (counted once)         |
 * | Tick without being clocked in                    | rejected NOT_ON_DUTY             |
 * | Slots nobody ticked                              | missed by the worker, one alert  |
 * | Offline tick arriving after "missed"             | counted, missed mark undone      |
 * | Reported problem (suspicious)                    | high-priority alert + push       |
 * | Checkpoint mode, a tag not scanned               | rejected CHECKPOINTS_INCOMPLETE  |
 * | Checkpoint mode, all tags scanned, no GPS        | accepted                         |
 * | Clock-out corrected earlier                      | later slots stop counting        |
 *
 * Shift times are set in the past and events are back-dated on the same boot clock (like an offline
 * phone), so every slot can be reached without waiting. Needs Docker (hard failure in CI).
 */
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  MemoryDueIndex,
  patrolMediaKeys,
  patrolMember,
  processDuePatrols,
  schema,
  selfieKeys,
  withTenant,
} from "@guardops/db";
import {
  CHECKPOINT_QR_PREFIX,
  circlePolygon,
  type GuardEventPayload,
  localDateOf,
  type PatrolPayload,
} from "@guardops/shared";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ConsolePushNotifier, PushNotifier } from "../src/notify/push.js";
import { csvCell } from "../src/patrols/patrols-admin.service.js";
import { JobQueue, type MemoryJobQueue } from "../src/queue/job-queue.js";
import { type MemoryStorage, Storage } from "../src/storage/storage.js";
import { Actor, client, dockerAvailable, type Stack, startStack } from "./support/harness.js";

const hasDocker = dockerAvailable();
if (!hasDocker) {
  if (process.env.CI) throw new Error("Docker is required for integration tests in CI.");
  console.warn(
    "\n⚠️  SKIPPING Phase 5 API integration tests: Docker is not available on this machine.\n",
  );
}

const TZ = "Africa/Freetown"; // UTC+0
const SITE: [number, number] = [-13.2317, 8.4657];
/** ~600 m east: outside the 80 m circle + 100 m buffer. */
const OUTSIDE: [number, number] = [SITE[0] + 0.00545, SITE[1]];
const SITE_B: [number, number] = [SITE[0] + 0.0273, SITE[1]];
const APP_VERSION = "1.1.0";
const MIN = 60_000;

type Settings = Record<string, Record<string, unknown> & object>;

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

  /** An event made at `at` (ms since epoch) on this boot — back-dated like an offline phone. */
  event(
    at: number,
    p: Partial<GuardEventPayload> & Pick<GuardEventPayload, "type">,
  ): GuardEventPayload {
    const back = Date.now() - at;
    return {
      v: 1,
      id: crypto.randomUUID(),
      deviceId: this.deviceId,
      assignmentId: null,
      clientTime: new Date(at).toISOString(),
      clock: { bootId: this.bootId, elapsedMs: this.elapsedMs - back },
      location: this.at(SITE, at),
      selfie: null,
      offline: back > 30_000,
      appVersion: APP_VERSION,
      ...p,
    };
  }

  at([lon, lat]: [number, number], fixTime = Date.now(), accuracyM = 12) {
    return { lat, lon, accuracyM, fixTime, mocked: false };
  }

  /** The boot-clock reading at a wall time (for checkpoint scans). */
  elapsedAt(at: number) {
    return this.elapsedMs - (Date.now() - at);
  }

  signed(e: GuardEventPayload) {
    const payload = JSON.stringify(e);
    return {
      payload,
      signature: sign("sha256", Buffer.from(payload), this.keys.privateKey).toString("base64"),
    };
  }
}

interface Result {
  id: string;
  status: string;
  reasons: string[];
  trustedTime: string;
}

const patrol = (p: Partial<PatrolPayload> = {}): PatrolPayload => ({
  slotHint: null,
  issues: [],
  note: null,
  checkpoints: [],
  photo: null,
  voice: null,
  ...p,
});

describe.skipIf(!hasDocker)("Phase 5 patrols (real DB + Redis)", () => {
  let stack: Stack;
  let api: ReturnType<typeof client>;
  let owner: Actor;
  let supA: Actor;
  let supB: Actor;
  let tenantId = "";
  let siteA = "";
  let siteB = "";
  let cp1 = "";
  let cp2 = "";
  let storage: MemoryStorage;
  let queue: MemoryJobQueue;
  let push: ConsolePushNotifier;
  const index = new MemoryDueIndex();
  /** Shift start (whole minute, ~97 minutes ago). Slot k is due at S + 15k; now is inside slot 6. */
  let S = 0;
  const T = (minutes: number) => S + minutes * MIN;
  const g1 = { id: "", phone: new Phone(), assignmentId: "" };
  const g2 = { id: "", phone: new Phone(), assignmentId: "" };
  const g3 = { id: "", phone: new Phone(), assignmentId: "" };

  const http = () => stack.http;
  const asPhone = (p: Phone, method: "get" | "post", url: string, body?: object) => {
    const r = request(http())
      [method](url)
      .set("authorization", `Bearer ${p.token}`)
      .set("x-app-version", APP_VERSION);
    return body ? r.send(body) : r;
  };
  const send = async (p: Phone, e: GuardEventPayload): Promise<Result> => {
    const r = await asPhone(p, "post", "/v1/me/clock", {
      clock: { bootId: p.bootId, elapsedMs: p.elapsedMs },
      events: [p.signed(e)],
    }).expect(200);
    return r.body.results[0] as Result;
  };
  const tick = (
    g: typeof g1,
    at: number,
    extra: Partial<GuardEventPayload> = {},
    pp: Partial<PatrolPayload> = {},
  ) =>
    g.phone.event(at, {
      type: "PATROL",
      assignmentId: g.assignmentId,
      patrol: patrol(pp),
      ...extra,
    });
  const status = (assignmentId: string) =>
    withTenant(stack.appDb, tenantId, async (tx) => {
      const [r] = await tx
        .select()
        .from(schema.patrolStatus)
        .where(eq(schema.patrolStatus.assignmentId, assignmentId));
      return r;
    });
  const settings = async (patch: (s: Settings) => void) => {
    const company = await api.get(owner, "/v1/company").expect(200);
    const s = structuredClone(company.body.settings) as Settings;
    patch(s);
    await api.send(owner, "put", "/v1/company/settings", s).expect(200);
  };
  /** What the worker's "watch" consumer does: put the API's watch jobs in the due index. */
  const drainWatches = async () => {
    for (const w of queue.patrolWatches.splice(0)) {
      await index.add(patrolMember(w.tenantId, w.assignmentId), new Date(w.at));
    }
  };

  async function newGuard(name: string, badge: string, p: Phone) {
    const g = await api
      .send(owner, "post", "/v1/staff", { fullName: name, badgeNumber: badge, homeSiteId: siteA })
      .expect(201);
    const code = await api
      .send(owner, "post", `/v1/staff/${g.body.id}/activation-code`)
      .expect(201);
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
    return g.body.id as string;
  }

  async function shiftAt(guardId: string, start: number, siteId = siteA) {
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

  beforeAll(async () => {
    stack = await startStack();
    api = client(stack);
    storage = stack.app.get(Storage) as MemoryStorage;
    queue = stack.app.get(JobQueue) as MemoryJobQueue;
    push = stack.app.get(PushNotifier) as ConsolePushNotifier;
    ({ tenantId, owner } = await api.newCompany("Lion Patrols", "owner@lion.test"));
    // 15-minute rounds, no early window, 5 minutes' grace, alert after 2 missed in a row; notes on.
    await settings((s) => {
      s.attendance!.reviewSamplePercent = 0;
      s.patrols = {
        ...s.patrols,
        enabled: true,
        intervalMinutes: 15,
        earlyWindowMinutes: 0,
        graceMinutes: 5,
        alertAfterMissed: 2,
        mode: "tick",
        photoNotes: true,
        voiceNotes: true,
      };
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
    // Every new site gets a "Main post"; a shift without a post patrols that one's route.
    const detail = await api.get(owner, `/v1/sites/${siteA}`).expect(200);
    const postId = detail.body.posts[0].id as string;
    const tag = async (label: string) => {
      const cp = await api
        .send(owner, "post", `/v1/posts/${postId}/checkpoints`, { label })
        .expect(201);
      return `${CHECKPOINT_QR_PREFIX}${cp.body.tagUid}`;
    };
    cp1 = await tag("Gate");
    cp2 = await tag("Warehouse door");

    S = Math.floor((Date.now() - 97 * MIN) / MIN) * MIN;
    g1.id = await newGuard("Abu Kamara", "LP-001", g1.phone);
    g2.id = await newGuard("Mariama Jalloh", "LP-002", g2.phone);
    g3.id = await newGuard("Sorie Conteh", "LP-003", g3.phone);
    g1.assignmentId = await shiftAt(g1.id, S);
    g2.assignmentId = await shiftAt(g2.id, S);
    g3.assignmentId = await shiftAt(g3.id, S);
    supA = await supervisor("supa@lion.test", "Supervisor Wharf", siteA);
    supB = await supervisor("supb@lion.test", "Supervisor Hill", siteB);
  }, 600_000);

  afterAll(async () => {
    await stack?.stop();
  });

  // ── tick mode ──────────────────────────────────────────────────────────────────────────────────

  describe("ticks", () => {
    let firstTick: GuardEventPayload;

    it("clock-in starts the shift's patrol record with the settings in force", async () => {
      const r = await send(
        g1.phone,
        g1.phone.event(T(2), { type: "CLOCK_IN", assignmentId: g1.assignmentId }),
      );
      expect(r.status).toBe("accepted");
      const s = await status(g1.assignmentId);
      expect(s).toMatchObject({
        intervalMin: 15,
        earlyMin: 0,
        graceMin: 5,
        mode: "tick",
        slotCount: 31,
        firstSlot: 1,
        lastSlot: 31,
        expectedCount: 31,
        photoNotes: true,
        voiceNotes: true,
      });
      // Watched from when slot 1 would be missed.
      expect(s!.nextDueAt?.getTime()).toBe(T(30));
      expect(queue.patrolWatches.at(-1)).toMatchObject({ assignmentId: g1.assignmentId });
      await drainWatches();
    });

    it("before the first slot opens → rejected OUTSIDE_SLOT", async () => {
      const r = await send(g1.phone, tick(g1, T(5)));
      expect(r).toMatchObject({ status: "rejected", reasons: ["OUTSIDE_SLOT"] });
    });

    it("from outside the site → rejected OUTSIDE_BOUNDARY, kept as evidence, nothing counted", async () => {
      const r = await send(g1.phone, tick(g1, T(16), { location: g1.phone.at(OUTSIDE, T(16)) }));
      expect(r).toMatchObject({ status: "rejected", reasons: ["OUTSIDE_BOUNDARY"] });
      expect((await status(g1.assignmentId))!.completedCount).toBe(0);
    });

    it("at the site inside the window → accepted, on time", async () => {
      firstTick = tick(g1, T(17));
      expect(await send(g1.phone, firstTick)).toMatchObject({ status: "accepted", reasons: [] });
      const s = await status(g1.assignmentId);
      expect(s).toMatchObject({ completedCount: 1, onTimeCount: 1, lateCount: 0 });
      expect(s!.completedSlots.startsWith("1")).toBe(true);
    });

    it("a second tick in the same slot, or the same event again → duplicate, counted once", async () => {
      expect((await send(g1.phone, tick(g1, T(20)))).status).toBe("duplicate");
      expect((await send(g1.phone, firstTick)).status).toBe("duplicate");
      expect((await status(g1.assignmentId))!.completedCount).toBe(1);
    });

    it("without being clocked in → rejected NOT_ON_DUTY", async () => {
      const r = await send(g2.phone, tick(g2, T(17)));
      expect(r).toMatchObject({ status: "rejected", reasons: ["NOT_ON_DUTY"] });
      const none = await send(g2.phone, tick(g2, T(17), { assignmentId: null }));
      expect(none).toMatchObject({ status: "rejected", reasons: ["NOT_ON_DUTY"] });
    });
  });

  // ── missed detection ───────────────────────────────────────────────────────────────────────────

  describe("missed patrols", () => {
    it("the worker marks every closed, unticked slot missed and alerts once", async () => {
      push.sent.length = 0;
      const r = await processDuePatrols(stack.appDb, index, new Date());
      expect(r).toMatchObject({ checked: 1, missedSlots: 4, failed: 0 });
      expect(r.alerts).toHaveLength(1);
      expect(r.alerts[0]).toMatchObject({ assignmentId: g1.assignmentId, streak: 4 });
      const s = await status(g1.assignmentId);
      expect(s).toMatchObject({ missedCount: 4, alertedStreak: 4 });
      // Slots 2–5 missed; next look when slot 6 closes.
      expect(s!.missedSlots.slice(0, 6)).toBe("011110");
      expect(s!.nextDueAt?.getTime()).toBe(T(105));
      expect(index.items.get(patrolMember(tenantId, g1.assignmentId))).toBe(T(105));

      // Nothing new is overdue: a second run does nothing.
      const again = await processDuePatrols(stack.appDb, index, new Date());
      expect(again).toMatchObject({ checked: 0, missedSlots: 0 });
    });

    it("an offline tick arriving later still counts (late) and undoes the missed mark", async () => {
      const r = await send(g1.phone, tick(g1, T(52)));
      expect(r.status).toBe("accepted");
      const s = await status(g1.assignmentId);
      expect(s).toMatchObject({ completedCount: 2, lateCount: 1, missedCount: 3 });
      expect(s!.missedSlots.slice(0, 6)).toBe("010110");
      // An old slot doesn't end the streak that was already alerted.
      expect(s!.alertedStreak).toBe(4);
    });

    it("the same streak getting longer doesn't alert again", async () => {
      const r = await processDuePatrols(stack.appDb, index, new Date(T(106)));
      expect(r).toMatchObject({ checked: 1, missedSlots: 1 });
      expect(r.alerts).toHaveLength(0);
    });
  });

  // ── reports, photo and voice ───────────────────────────────────────────────────────────────────

  describe("quick report, photo and voice note", () => {
    it("a suspicious report alerts the site's managers at high priority, with photo and voice", async () => {
      // Photo: same upload as a selfie. Voice: its own upload link.
      const jpeg = await sharp({
        create: { width: 1600, height: 1200, channels: 3, background: "#445566" },
      })
        .withExif({ IFD0: { Make: "Itel", Model: "A70" } })
        .jpeg()
        .toBuffer();
      const photoId = crypto.randomUUID();
      const photoSha = createHash("sha256").update(jpeg).digest("hex");
      await asPhone(g1.phone, "post", "/v1/me/selfies", { photoId, sha256: photoSha }).expect(200);
      await storage.put(
        selfieKeys(tenantId, g1.id, photoId).raw,
        new Uint8Array(jpeg),
        "image/jpeg",
      );

      const voice = new Uint8Array(40_000).fill(7);
      const voiceId = crypto.randomUUID();
      const voiceSha = createHash("sha256").update(voice).digest("hex");
      const link = await asPhone(g1.phone, "post", "/v1/me/voice-notes", {
        voiceId,
        sha256: voiceSha,
      }).expect(200);
      expect(link.body).toMatchObject({ method: "PUT", headers: { "content-type": "audio/mp4" } });
      await storage.put(patrolMediaKeys(tenantId, g1.id, voiceId).voice, voice, "audio/mp4");

      push.sent.length = 0;
      const now = Date.now();
      const r = await send(
        g1.phone,
        tick(
          g1,
          now,
          {},
          {
            issues: ["suspicious"],
            note: "Two men at the back fence",
            photo: { photoId, sha256: photoSha },
            voice: { voiceId, sha256: voiceSha, seconds: 12 },
          },
        ),
      );
      expect(r.status).toBe("accepted");

      const sent = push.sent.find((m) => m.kind === "patrol_issue");
      expect(sent?.data).toMatchObject({ guardId: g1.id, siteId: siteA, priority: "high" });
      expect(sent?.userIds.length).toBeGreaterThan(0);
      expect(queue.patrolPhotos.at(-1)).toMatchObject({ photoId, guardId: g1.id });

      const [log] = await withTenant(stack.appDb, tenantId, (tx) =>
        tx.select().from(schema.patrolLogs).where(eq(schema.patrolLogs.id, r.id)),
      );
      expect(log).toMatchObject({
        status: "LATE",
        slot: 6,
        comment: "Two men at the back fence",
        photoKey: patrolMediaKeys(tenantId, g1.id, photoId).photo,
        voiceKey: patrolMediaKeys(tenantId, g1.id, voiceId).voice,
        voiceSeconds: 12,
      });
      expect(log!.issueCodes).toBe(1 << 2); // "suspicious"
      // Slot 6 had been marked missed by the forward-dated run above; the tick undoes it and ends
      // the streak.
      const s = await status(g1.assignmentId);
      expect(s).toMatchObject({ completedCount: 3, missedCount: 3, alertedStreak: 0 });
    });

    it("the guard's Home card shows the patrol progress", async () => {
      const r = await asPhone(g1.phone, "get", "/v1/me/today").expect(200);
      expect(r.body.current.patrol).toMatchObject({
        intervalMinutes: 15,
        mode: "tick",
        first: 1,
        last: 31,
        completed: [1, 3, 6],
        late: [3, 6],
        missed: [2, 4, 5],
        photoNotes: true,
        voiceNotes: true,
      });
    });
  });

  // ── checkpoint mode ────────────────────────────────────────────────────────────────────────────

  describe("checkpoint mode (QR tags)", () => {
    it("the route comes from the post's checkpoints", async () => {
      await settings((s) => {
        s.patrols!.mode = "checkpoints";
      });
      const r = await send(
        g3.phone,
        g3.phone.event(T(2), { type: "CLOCK_IN", assignmentId: g3.assignmentId }),
      );
      expect(r.status).toBe("accepted");
      // A later settings change doesn't touch a shift already running (spec §10.1).
      await settings((s) => {
        s.patrols!.mode = "tick";
      });
      const today = await asPhone(g3.phone, "get", "/v1/me/today").expect(200);
      expect(today.body.current.patrol.mode).toBe("checkpoints");
      expect(today.body.current.patrol.checkpoints.map((c: { label: string }) => c.label)).toEqual([
        "Gate",
        "Warehouse door",
      ]);
    });

    it("a tag not scanned → rejected CHECKPOINTS_INCOMPLETE", async () => {
      const r = await send(
        g3.phone,
        tick(g3, T(18), {}, { checkpoints: [{ code: cp1, elapsedMs: g3.phone.elapsedAt(T(16)) }] }),
      );
      expect(r).toMatchObject({ status: "rejected", reasons: ["CHECKPOINTS_INCOMPLETE"] });
    });

    it("scans from an earlier round don't count for this one", async () => {
      const r = await send(
        g3.phone,
        tick(
          g3,
          T(33),
          {},
          {
            checkpoints: [
              { code: cp1, elapsedMs: g3.phone.elapsedAt(T(16)) },
              { code: cp2, elapsedMs: g3.phone.elapsedAt(T(31)) },
            ],
          },
        ),
      );
      expect(r).toMatchObject({ status: "rejected", reasons: ["CHECKPOINTS_INCOMPLETE"] });
    });

    it("all tags scanned in the window, no GPS → accepted (the tags prove the place)", async () => {
      const r = await send(
        g3.phone,
        tick(
          g3,
          T(19),
          { location: null },
          {
            checkpoints: [
              { code: cp2, elapsedMs: g3.phone.elapsedAt(T(16)) },
              { code: cp1, elapsedMs: g3.phone.elapsedAt(T(18)) },
            ],
          },
        ),
      );
      expect(r).toMatchObject({ status: "accepted", reasons: [] });
      expect((await status(g3.assignmentId))!.completedCount).toBe(1);
    });

    it("all tags scanned but the phone reports being outside the site → rejected", async () => {
      const r = await send(
        g3.phone,
        tick(
          g3,
          T(34),
          { location: g3.phone.at(OUTSIDE, T(34)) },
          {
            checkpoints: [
              { code: cp1, elapsedMs: g3.phone.elapsedAt(T(31)) },
              { code: cp2, elapsedMs: g3.phone.elapsedAt(T(32)) },
            ],
          },
        ),
      );
      expect(r.status).toBe("rejected");
      expect(r.reasons).toContain("OUTSIDE_BOUNDARY");
    });
  });

  // ── admin pages ────────────────────────────────────────────────────────────────────────────────

  describe("admin patrol pages", () => {
    const range = () =>
      `from=${new Date(T(-60)).toISOString()}&to=${new Date(T(540)).toISOString()}`;

    it("today's shifts with patrol %, scoped to the supervisor's sites", async () => {
      const r = await api.get(owner, `/v1/patrols/shifts?${range()}`).expect(200);
      const row = r.body.find((x: { assignmentId: string }) => x.assignmentId === g1.assignmentId);
      expect(row).toMatchObject({
        guardName: "Abu Kamara",
        siteName: "Wharf Gate",
        postName: "Main post",
        expected: 31,
        completed: 3,
        onTime: 1,
        late: 2,
        missed: 3,
        percent: 50,
        issues: 1,
      });
      const a = await api.get(supA, `/v1/patrols/shifts?${range()}`).expect(200);
      expect(a.body.some((x: { assignmentId: string }) => x.assignmentId === g1.assignmentId)).toBe(
        true,
      );
      const b = await api.get(supB, `/v1/patrols/shifts?${range()}`).expect(200);
      expect(b.body).toEqual([]);
      await api.get(owner, "/v1/patrols/shifts?from=2026-01-01&to=2026-12-31").expect(400);
    });

    it("one shift: timeline dots and every tick, refused ones too, with media links", async () => {
      const r = await api.get(supA, `/v1/patrols/shifts/${g1.assignmentId}`).expect(200);
      expect(r.body.timeline).toHaveLength(31);
      expect(r.body.timeline.slice(0, 7).map((d: { status: string }) => d.status)).toEqual([
        "ON_TIME",
        "MISSED",
        "LATE",
        "MISSED",
        "MISSED",
        "LATE",
        "UPCOMING",
      ]);
      const statuses = r.body.logs.map((l: { status: string }) => l.status);
      expect(statuses.filter((s: string) => s === "REFUSED")).toHaveLength(2);
      const reported = r.body.logs.find((l: { issues: string[] }) => l.issues.length);
      expect(reported).toMatchObject({ issues: ["suspicious"], voiceSeconds: 12 });
      expect(reported.photoUrl).toMatch(/^memory:\/\/tenants\//);
      expect(reported.voiceUrl).toMatch(/\.m4a$/);
      await api.get(supB, `/v1/patrols/shifts/${g1.assignmentId}`).expect(404);
    });

    it("completion by site, guard and day", async () => {
      const bySite = await api.get(owner, `/v1/patrols/summary?${range()}&by=site`).expect(200);
      expect(bySite.body).toEqual([
        expect.objectContaining({ key: siteA, label: "Wharf Gate", shifts: 2, completed: 4 }),
      ]);
      const byGuard = await api.get(owner, `/v1/patrols/summary?${range()}&by=guard`).expect(200);
      expect(byGuard.body.map((x: { label: string }) => x.label)).toEqual([
        "Abu Kamara",
        "Sorie Conteh",
      ]);
      const byDay = await api
        .get(owner, `/v1/patrols/summary?${range()}&by=day&tz=${TZ}`)
        .expect(200);
      expect(byDay.body[0].key).toBe(localDateOf(new Date(S), TZ));
      await api.get(owner, `/v1/patrols/summary?${range()}&by=day&tz=Mars/Base`).expect(400);
    });

    it("issues feed, filtered by type", async () => {
      const all = await api.get(owner, `/v1/patrols/issues?${range()}`).expect(200);
      expect(all.body.items).toHaveLength(1);
      expect(all.body.items[0]).toMatchObject({
        guardName: "Abu Kamara",
        issues: ["suspicious"],
        comment: "Two men at the back fence",
      });
      const fire = await api.get(owner, `/v1/patrols/issues?${range()}&type=fire`).expect(200);
      expect(fire.body.items).toHaveLength(0);
      const scoped = await api.get(supB, `/v1/patrols/issues?${range()}`).expect(200);
      expect(scoped.body.items).toHaveLength(0);
    });

    it("CSV export, safe to open in a spreadsheet", async () => {
      const r = await api.get(owner, `/v1/patrols/export.csv?${range()}`).expect(200);
      expect(r.headers["content-type"]).toMatch(/text\/csv/);
      const lines = r.text.split("\n");
      expect(lines[0]).toContain('"Completion %"');
      expect(lines.some((l) => l.includes('"Abu Kamara"') && l.includes('"50"'))).toBe(true);
      expect(csvCell("=HYPERLINK(1)")).toBe(`"'=HYPERLINK(1)"`);
      await api.get(supA, `/v1/patrols/export.csv?${range()}`).expect(200);
    });

    it("alerts: missed-patrol and reported-problem alerts; supervisors resolve their own", async () => {
      const open = await api.get(owner, "/v1/alerts").expect(200);
      expect(open.body.map((a: { kind: string }) => a.kind).sort()).toEqual([
        "patrol_issue",
        "patrol_missed",
      ]);
      const issue = open.body.find((a: { kind: string }) => a.kind === "patrol_issue");
      expect(issue).toMatchObject({ priority: "high", guardName: "Abu Kamara", siteId: siteA });
      await api.send(supB, "post", `/v1/alerts/${issue.id}/resolve`).expect(404);
      await api.send(supA, "post", `/v1/alerts/${issue.id}/resolve`).expect(200);
      const left = await api.get(owner, "/v1/alerts").expect(200);
      expect(left.body).toHaveLength(1);
      const all = await api.get(owner, "/v1/alerts?open=0").expect(200);
      expect(all.body).toHaveLength(2);
    });
  });

  // ── corrections move the counted range ─────────────────────────────────────────────────────────

  describe("clock time corrections", () => {
    it("an earlier clock-out stops later slots counting (D-052); ticks stay in the history", async () => {
      await api
        .send(owner, "post", `/v1/assignments/${g1.assignmentId}/corrections`, {
          kind: "set_out",
          time: new Date(T(70)).toISOString(),
          reason: "Left early, supervisor agreed",
        })
        .expect(201);
      const s = await status(g1.assignmentId);
      expect(s).toMatchObject({
        firstSlot: 1,
        lastSlot: 4,
        expectedCount: 4,
        completedCount: 2, // slots 1 and 3; slot 6 no longer counts
        lateCount: 1,
        missedCount: 2, // slots 2 and 4
        nextDueAt: null,
      });
      const r = await api.get(owner, `/v1/patrols/shifts/${g1.assignmentId}`).expect(200);
      expect(r.body.timeline[5].status).toBe("NOT_COUNTED");
      expect(r.body.shift.percent).toBe(50);
    });
  });
});
