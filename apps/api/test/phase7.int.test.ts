/**
 * Phase 7 end to end (real DB + Redis): the Alerts page API, people's alert settings, browser alerts,
 * the guard app's push token, "I'm safe" answers, "Send a replacement" and the WhatsApp webhook.
 * The ladders themselves (who is told when, exactly once) are tested in packages/db/test/phase7 and
 * simulator-ladders.int.test.ts; here we check the API around them.
 */
import { createHmac, createSign, randomUUID } from "node:crypto";
import { newId, seedDemo, type SimGuardKey } from "@guardops/db";
import { HEADER_APP_VERSION, whatsappMessageKey } from "@guardops/shared";
import { Redis } from "ioredis";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { JobQueue, type MemoryJobQueue } from "../src/queue/job-queue.js";
import { Actor, client, dockerAvailable, type Stack, startStack } from "./support/harness.js";

const WA_SECRET = "int-test-whatsapp-app-secret";

describe.skipIf(!dockerAvailable)("Phase 7 alerts API", () => {
  let stack: Stack;
  let api: ReturnType<typeof client>;
  let queue: MemoryJobQueue;
  let redis: Redis;
  let tenantId: string;
  let owner: Actor;
  let supA: Actor;
  let supB: Actor;
  let supAId: string;
  let guards: SimGuardKey[];
  let siteA: string;
  let siteB: string;
  const q = (sql: string, p: unknown[] = []) => stack.admin.query(sql, p);

  /** A guard phone: PIN sign-in, then signed events like the app. */
  async function phone(g: SimGuardKey) {
    const login = await request(stack.http)
      .post("/v1/auth/guard/login")
      .set(HEADER_APP_VERSION, "1.0.0")
      .send({ tenantId, deviceId: g.deviceId, pin: "2468" })
      .expect(200);
    const token = login.body.accessToken as string;
    const bootId = `t-${randomUUID().slice(0, 8)}`;
    const call = (method: "get" | "post", url: string, body?: object) =>
      request(stack.http)
        [method](url)
        .set("authorization", `Bearer ${token}`)
        .set(HEADER_APP_VERSION, "1.0.0")
        .send(body);
    const event = async (type: string, assignmentId: string | null = null) => {
      const payload = JSON.stringify({
        v: 1,
        id: randomUUID(),
        type,
        deviceId: g.deviceId,
        assignmentId,
        clientTime: new Date().toISOString(),
        clock: { bootId, elapsedMs: 5_000_000 },
        location: null,
        selfie: null,
        offline: false,
        appVersion: "1.0.0",
        qr: null,
      });
      const signature = createSign("sha256").update(payload).sign(g.privateKey).toString("base64");
      const r = await call("post", "/v1/me/clock", {
        clock: { bootId, elapsedMs: 5_000_100 },
        events: [{ payload, signature }],
      }).expect(200);
      return r.body.results[0] as { id: string; status: string; reasons: string[] };
    };
    return { call, event };
  }

  async function supervisor(email: string, name: string, siteId: string) {
    await api
      .send(owner, "post", "/v1/users/invitations", { email, fullName: name, role: "SUPERVISOR" })
      .expect(201);
    await api.acceptInvite(email, name, "supervisor password 1");
    const a = new Actor();
    await api.webLogin(a, "/v1/auth", email, "supervisor password 1");
    const users = await api.get(owner, "/v1/users").expect(200);
    const id = (users.body.items ?? users.body).find((u: { email: string }) => u.email === email)
      .id as string;
    await api.send(owner, "put", `/v1/users/${id}/sites`, { siteIds: [siteId] }).expect(200);
    return { actor: a, id };
  }

  beforeAll(async () => {
    process.env.VAPID_PUBLIC_KEY = "BPublicKeyForTests_0123456789abcdefghijklmnopqrstuvwxyz";
    process.env.WHATSAPP_APP_SECRET = WA_SECRET;
    process.env.WHATSAPP_VERIFY_TOKEN = "verify-me";
    stack = await startStack();
    api = client(stack);
    queue = stack.app.get(JobQueue) as MemoryJobQueue;
    redis = new Redis(process.env.REDIS_URL!);
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_PLATFORM_URL });
    const seeded = await seedDemo(pool, {
      guards: 8,
      sites: 2,
      daysBack: 0,
      daysAhead: 1,
      slug: "phase7",
      ownerEmail: "owner@phase7.test",
      ownerPassword: "a-long-demo-password",
      pin: "2468",
      dataKey: process.env.AUTH_DATA_KEY!,
      seed: 11,
    });
    await pool.end();
    tenantId = seeded.tenantId;
    guards = seeded.sim.guards;
    siteA = guards[0]!.siteId;
    siteB = guards.find((g) => g.siteId !== siteA)!.siteId;
    owner = new Actor();
    await api.webLogin(owner, "/v1/auth", "owner@phase7.test", "a-long-demo-password");
    const a = await supervisor("supa@phase7.test", "Supervisor Aminata", siteA);
    supA = a.actor;
    supAId = a.id;
    supB = (await supervisor("supb@phase7.test", "Supervisor Bockarie", siteB)).actor;
  }, 600_000);

  afterAll(async () => {
    await redis?.quit();
    await stack?.stop();
    for (const k of ["VAPID_PUBLIC_KEY", "WHATSAPP_APP_SECRET", "WHATSAPP_VERIFY_TOKEN"])
      delete process.env[k];
  });

  describe("SOS", () => {
    let alertId: string;

    it("the app's SOS raises an alert; its first step is queued at once", async () => {
      queue.notify.length = 0;
      const g = await phone(guards[0]!);
      const r = await g.event("SOS");
      expect(r.status).not.toBe("invalid");
      const list = await api.get(owner, "/v1/alerts?kind=sos").expect(200);
      expect(list.body).toHaveLength(1);
      alertId = list.body[0].id;
      expect(list.body[0]).toMatchObject({
        status: "open",
        siteId: siteA,
        guardId: guards[0]!.guardId,
        stepsTotal: 1,
      });
      expect(queue.notify.map((n) => n.job)).toContainEqual({
        type: "alert_now",
        tenantId,
        alertId,
      });
      const counts = await api.get(owner, "/v1/alerts/counts").expect(200);
      expect(counts.body).toMatchObject({ active: 1, emergency: 1 });
    });

    it("supervisors only see and act on their own sites' alerts", async () => {
      expect((await api.get(supB, "/v1/alerts").expect(200)).body).toEqual([]);
      await api.send(supB, "post", `/v1/alerts/${alertId}/acknowledge`).expect(404);
      await api.get(supB, `/v1/alerts/${alertId}`).expect(404);
      expect((await api.get(supA, "/v1/alerts").expect(200)).body).toHaveLength(1);
    });

    it("acknowledging stops the ladder and tells the guard help is coming", async () => {
      queue.notify.length = 0;
      await api.send(supA, "post", `/v1/alerts/${alertId}/acknowledge`).expect(200);
      expect(queue.notify.map((n) => n.job)).toContainEqual({
        type: "guard_push",
        tenantId,
        userIds: [guards[0]!.guardId],
        kind: "sos_seen",
        data: { name: "Supervisor Aminata" },
      });
      const [row] = (await q(`select status, next_step_at from alerts where id = $1`, [alertId]))
        .rows;
      expect(row).toMatchObject({ status: "acknowledged", next_step_at: null });
      const today = await (await phone(guards[0]!)).call("get", "/v1/me/today").expect(200);
      expect(today.body.sos).toMatchObject({ alertId, acknowledgedByName: "Supervisor Aminata" });
      // Twice is harmless.
      await api.send(supA, "post", `/v1/alerts/${alertId}/acknowledge`).expect(200);
    });

    it("resolving keeps the note; the detail shows the timeline with names", async () => {
      await api
        .send(supA, "post", `/v1/alerts/${alertId}/resolve`, {
          note: "Guard was safe, false alarm",
        })
        .expect(200);
      const d = await api.get(owner, `/v1/alerts/${alertId}`).expect(200);
      expect(d.body.status).toBe("resolved");
      expect(d.body.timeline.map((e: { type: string }) => e.type)).toEqual([
        "raised",
        "acknowledged",
        "resolved",
      ]);
      expect(d.body.timeline[2]).toMatchObject({
        byName: "Supervisor Aminata",
        note: "Guard was safe, false alarm",
      });
      expect((await api.get(owner, "/v1/alerts").expect(200)).body).toEqual([]);
      expect((await api.get(owner, "/v1/alerts?status=resolved").expect(200)).body).toHaveLength(1);
      // Old admin pages: open=0 lists everything.
      expect((await api.get(owner, "/v1/alerts?open=0").expect(200)).body).toHaveLength(1);
    });
  });

  describe("Send a replacement", () => {
    let alertId: string;
    let oldAssignment: string;
    let oldGuard: string;

    beforeAll(async () => {
      // A booking at site A that has not ended, with a "late" alert as the scheduler would raise.
      const [b] = (
        await q(
          `select a.id, a.guard_id from shift_assignments a join shifts s on s.id = a.shift_id
            where a.tenant_id = $1 and s.site_id = $2 and a.end_at > now() + interval '2 hours'
              and a.status in ('scheduled', 'confirmed') order by a.start_at limit 1`,
          [tenantId, siteA],
        )
      ).rows;
      oldAssignment = b.id;
      oldGuard = b.guard_id;
      alertId = newId();
      await q(
        `insert into alerts (id, tenant_id, kind, priority, site_id, guard_id, assignment_id, timeline)
         values ($1, $2, 'late', 'high', $3, $4, $5, '[]')`,
        [alertId, tenantId, siteA, oldGuard, oldAssignment],
      );
    });

    it("supervisors can't (no schedule rights); managers see who could go, nearest first", async () => {
      await api.get(supA, `/v1/alerts/${alertId}/replacements`).expect(403);
      const r = await api.get(owner, `/v1/alerts/${alertId}/replacements`).expect(200);
      expect(r.body.length).toBeGreaterThan(0);
      expect(r.body.map((c: { guardId: string }) => c.guardId)).not.toContain(oldGuard);
      for (const c of r.body) {
        expect(c.warnings).not.toContain("SHORT_REST");
        expect(c.warnings).not.toContain("TOO_MANY_HOURS");
      }
      const d = r.body.map((c: { distanceM: number | null }) => c.distanceM ?? Infinity);
      expect(d[0]).toBeLessThanOrEqual(d.at(-1));
    });

    it("books the new guard, marks the old booking replaced, closes the alert, pushes the guard", async () => {
      queue.notify.length = 0;
      const cands = (await api.get(owner, `/v1/alerts/${alertId}/replacements`).expect(200)).body;
      const pick = cands[0].guardId as string;
      const r = await api
        .send(owner, "post", `/v1/alerts/${alertId}/replace`, { guardId: pick })
        .expect(200);
      const rows = (
        await q(`select id, guard_id, status from shift_assignments where id = any($1)`, [
          [oldAssignment, r.body.assignmentId],
        ])
      ).rows;
      expect(rows.find((x) => x.id === oldAssignment)?.status).toBe("replaced");
      expect(rows.find((x) => x.id === r.body.assignmentId)?.guard_id).toBe(pick);
      const d = await api.get(owner, `/v1/alerts/${alertId}`).expect(200);
      expect(d.body.status).toBe("resolved");
      expect(d.body.timeline.map((e: { type: string }) => e.type)).toEqual(
        expect.arrayContaining(["replaced", "auto_resolved"]),
      );
      expect(queue.notify.map((n) => n.job)).toContainEqual(
        expect.objectContaining({ type: "guard_push", userIds: [pick], kind: "replacement" }),
      );
      // A second try is refused (already closed).
      await api.send(owner, "post", `/v1/alerts/${alertId}/replace`, { guardId: pick }).expect(409);
    });
  });

  describe("my alert settings", () => {
    it("defaults: WhatsApp, then SMS, then email; browser alerts offered", async () => {
      const r = await api.get(owner, "/v1/me/notifications").expect(200);
      expect(r.body).toMatchObject({
        order: ["whatsapp", "sms", "email"],
        whatsappOptIn: false,
        email: "owner@phase7.test",
        webPush: { publicKey: process.env.VAPID_PUBLIC_KEY, subscriptions: 0 },
      });
      expect(r.body.available).toMatchObject({ whatsapp: true, email: true, webpush: true });
    });

    it("WhatsApp needs a phone; the 'yes' is kept with its date and audited", async () => {
      await api
        .send(owner, "put", "/v1/me/notifications", {
          phone: null,
          whatsappOptIn: true,
          order: ["whatsapp", "email"],
        })
        .expect(400);
      const r = await api
        .send(owner, "put", "/v1/me/notifications", {
          phone: "+232 76 555-111",
          whatsappOptIn: true,
          order: ["email", "whatsapp", "email"],
        })
        .expect(200);
      expect(r.body).toMatchObject({
        phone: "+23276555111",
        whatsappOptIn: true,
        order: ["email", "whatsapp"],
      });
      const [u] = (
        await q(`select whatsapp_opt_in_at from users where email = 'owner@phase7.test'`)
      ).rows;
      expect(u.whatsapp_opt_in_at).not.toBeNull();
      const [a] = (
        await q(
          `select data from audit_logs where tenant_id = $1 and action = 'user.notifications_updated'`,
          [tenantId],
        )
      ).rows;
      expect(a.data).toMatchObject({ whatsappOptIn: true, phoneChanged: true });
      expect(a.data.whatsappConsentAt).toBeDefined();
    });

    it("test message: queued for the worker, at most once a minute", async () => {
      queue.notify.length = 0;
      await api.send(owner, "post", "/v1/me/notifications/test").expect(202);
      await api.send(owner, "post", "/v1/me/notifications/test").expect(202);
      expect(queue.notify).toHaveLength(2);
      expect(queue.notify[0]!.job).toMatchObject({ type: "test", tenantId });
      expect(queue.notify[0]!.jobId).toBe(queue.notify[1]!.jobId); // BullMQ keeps one per id
    });

    it("browser alerts: save this browser, then forget it", async () => {
      const sub = {
        endpoint: "https://push.example.test/abc",
        keys: { p256dh: "p".repeat(40), auth: "auth-secret" },
      };
      await api.send(supA, "post", "/v1/me/notifications/web-push", sub).expect(200);
      await api.send(supA, "post", "/v1/me/notifications/web-push", sub).expect(200);
      expect((await api.get(supA, "/v1/me/notifications").expect(200)).body.webPush).toMatchObject({
        subscriptions: 1,
      });
      await api
        .send(supA, "delete", "/v1/me/notifications/web-push", { endpoint: sub.endpoint })
        .expect(200);
      expect(
        (
          await q(`select count(*)::int n from web_push_subscriptions where tenant_id = $1`, [
            tenantId,
          ])
        ).rows[0].n,
      ).toBe(0);
    });

    it("guards register their app's push token instead (and can't use the staff settings)", async () => {
      const g = await phone(guards[1]!);
      await g.call("get", "/v1/me/notifications").expect(403);
      await g.call("post", "/v1/me/push-token", { token: "not-a-token" }).expect(400);
      await g
        .call("post", "/v1/me/push-token", { token: "ExponentPushToken[abc123XYZ]" })
        .expect(200);
      const [d] = (await q(`select push_token from devices where id = $1`, [guards[1]!.deviceId]))
        .rows;
      expect(d.push_token).toBe("ExponentPushToken[abc123XYZ]");
    });
  });

  describe("wellness checks", () => {
    it("'I'm safe' from the app answers the check and closes a missed-check alert", async () => {
      const g = guards[2]!;
      await q(
        `update tenants set settings = jsonb_set(settings, '{alerts}', '{"wellness": {"enabled": true, "everyMinutes": 30, "answerMinutes": 5}}') where id = $1`,
        [tenantId],
      );
      const [b] = (
        await q(
          `select a.id, s.site_id, a.start_at, a.end_at from shift_assignments a join shifts s on s.id = a.shift_id
            where a.guard_id = $1 and a.end_at > now() and a.status in ('scheduled', 'confirmed')
            order by a.start_at limit 1`,
          [g.guardId],
        )
      ).rows;
      await q(`update shift_assignments set status = 'on_duty' where id = $1`, [b.id]);
      await q(
        `insert into shift_presence (assignment_id, tenant_id, guard_id, site_id, start_at, end_at,
           clocked_in_at, grace_min, lost_min, buffer_m, upload_s)
         values ($1, $2, $3, $4, $5, $6, now() - interval '1 hour', 5, 15, 25, 120)`,
        [b.id, tenantId, g.guardId, b.site_id, b.start_at, b.end_at],
      );
      const alertId = newId();
      await q(
        `insert into alerts (id, tenant_id, kind, priority, site_id, guard_id, assignment_id, timeline)
         values ($1, $2, 'wellness_missed', 'high', $3, $4, $5, '[]')`,
        [alertId, tenantId, b.site_id, g.guardId, b.id],
      );
      const p = await phone(g);
      const today = await p.call("get", "/v1/me/today").expect(200);
      expect(today.body.wellness).toMatchObject({ everyMinutes: 30, answerMinutes: 5 });
      const r = await p.event("WELLNESS_ACK", b.id);
      expect(r.status).not.toBe("rejected");
      const [a] = (await q(`select status from alerts where id = $1`, [alertId])).rows;
      expect(a.status).toBe("resolved");
      const [s] = (
        await q(`select wellness_last_at from shift_presence where assignment_id = $1`, [b.id])
      ).rows;
      expect(s.wellness_last_at).not.toBeNull();
    });
  });

  describe("WhatsApp delivery reports", () => {
    const sign = (body: string) =>
      `sha256=${createHmac("sha256", WA_SECRET).update(body).digest("hex")}`;
    const post = (body: string, sig?: string) => {
      const r = request(stack.http)
        .post("/v1/webhooks/whatsapp")
        .set("content-type", "application/json");
      if (sig) r.set("x-hub-signature-256", sig);
      return r.send(body);
    };
    const report = (id: string, status: string) =>
      JSON.stringify({
        object: "whatsapp_business_account",
        entry: [
          {
            changes: [
              {
                value: {
                  statuses: [
                    {
                      id,
                      status,
                      ...(status === "failed" && {
                        errors: [{ code: 131026, title: "Undeliverable" }],
                      }),
                    },
                  ],
                },
              },
            ],
          },
        ],
      });

    it("Meta's verification: the right token gets the challenge back", async () => {
      const ok = await request(stack.http)
        .get(
          "/v1/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=42xyz",
        )
        .expect(200);
      expect(ok.text).toBe("42xyz");
      await request(stack.http)
        .get("/v1/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1")
        .expect(403);
    });

    it("unsigned or wrongly signed reports are refused", async () => {
      const body = report("wamid.X", "delivered");
      await post(body).expect(401);
      await post(body, sign(body + " ")).expect(401);
      await post(body, "sha256=00").expect(401);
    });

    it("delivered moves the row forward; failed sends it by the next channel", async () => {
      const [a] = (
        await q(`select id from alerts where tenant_id = $1 and kind = 'sos'`, [tenantId])
      ).rows;
      const logId = newId();
      await q(
        `insert into notifications_log (id, tenant_id, user_id, alert_id, step, channel, template,
           dedup_key, status, provider_id, billable, sent_at)
         values ($1, $2, $3, $4, 0, 'whatsapp', 'sos', $5, 'sent', 'wamid.T1', true, now())`,
        [logId, tenantId, supAId, a.id, `a:${a.id}:0:${supAId}:whatsapp`],
      );
      await redis.set(whatsappMessageKey("wamid.T1"), `${tenantId}:${logId}`, "EX", 600);
      const delivered = report("wamid.T1", "delivered");
      await post(delivered, sign(delivered)).expect(200);
      const status = async () =>
        (await q(`select status from notifications_log where id = $1`, [logId])).rows[0].status;
      expect(await status()).toBe("delivered");
      queue.notify.length = 0;
      const failed = report("wamid.T1", "failed");
      await post(failed, sign(failed)).expect(200);
      expect(await status()).toBe("failed");
      expect(queue.notify).toEqual([
        { job: { type: "fallback", tenantId, logId }, jobId: `fb-${logId}` },
      ]);
      // Reports for messages we don't know are acknowledged and ignored.
      const unknown = report("wamid.unknown", "read");
      await post(unknown, sign(unknown)).expect(200);
    });
  });

  it("the company's message allowance: used this month vs the cap", async () => {
    const r = await api.get(owner, "/v1/alerts/usage").expect(200);
    // The demo company is on Premium (5,000 a month, Phase 9 D-098).
    expect(r.body).toMatchObject({ cap: 5000, used: 1 });
    expect(r.body.month).toMatch(/^\d{4}-\d{2}$/);
  });

  it("Home: the set-up checklist reads real data, and the live numbers count absent guards", async () => {
    const r = await api.get(owner, "/v1/company/setup").expect(200);
    // The demo company has sites, guards, a schedule, supervisors and activated phones.
    expect(r.body).toEqual({
      sites: true,
      staff: true,
      schedule: true,
      supervisors: true,
      app: true,
    });

    const before = (await api.get(owner, "/v1/live/summary").expect(200)).body.absent as number;
    expect(typeof before).toBe("number");
    // A shift starting today (the demo company runs on Freetown time = UTC) becomes a no-show.
    const asg = await q(
      `SELECT id FROM shift_assignments WHERE tenant_id = $1
         AND status NOT IN ('cancelled','replaced','on_leave','no_show')
         AND start_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
         AND start_at < (date_trunc('day', now() AT TIME ZONE 'UTC') + interval '1 day') AT TIME ZONE 'UTC'
       LIMIT 1`,
      [tenantId],
    );
    expect(asg.rows).toHaveLength(1);
    await q(`UPDATE shift_assignments SET status = 'no_show' WHERE id = $1`, [asg.rows[0].id]);
    const after = (await api.get(owner, "/v1/live/summary").expect(200)).body.absent as number;
    expect(after).toBe(before + 1);
  });

  it("the schedule grid shows each booking's patrol % so far", async () => {
    const row = await q(
      `SELECT a.id, a.guard_id, a.start_at, a.end_at, s.site_id, s.post_id
         FROM shift_assignments a JOIN shifts s ON s.id = a.shift_id
        WHERE a.tenant_id = $1 AND a.status NOT IN ('cancelled','replaced','on_leave')
          AND s.site_id = $2
          AND NOT EXISTS (SELECT 1 FROM patrol_status p WHERE p.assignment_id = a.id)
        ORDER BY a.start_at LIMIT 1`,
      [tenantId, siteA],
    );
    const b = row.rows[0];
    await q(
      `INSERT INTO patrol_status (assignment_id, tenant_id, guard_id, site_id, post_id, start_at, end_at,
         interval_min, early_min, grace_min, mode, note_rule, alert_after, slot_count,
         expected_count, completed_count, on_time_count, missed_count)
       VALUES ($1,$2,$3,$4,$5,$6,$7,30,5,10,'tick','optional',3,16,16,7,7,3)`,
      [b.id, tenantId, b.guard_id, b.site_id, b.post_id, b.start_at, b.end_at],
    );
    const tz = "Africa/Freetown";
    const day = new Date(b.start_at).toLocaleDateString("en-CA", { timeZone: tz });
    const dow = (new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7;
    const monday = new Date(Date.parse(`${day}T12:00:00Z`) - dow * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const week = await api
      .get(owner, `/v1/schedule/week?siteId=${siteA}&start=${monday}`)
      .expect(200);
    const all = week.body.shifts.flatMap(
      (x: { assignments: { id: string; patrolPercent: number | null }[] }) => x.assignments,
    );
    expect(all.find((x: { id: string }) => x.id === b.id).patrolPercent).toBe(70); // 7 ÷ (7 + 3)
  });
});
