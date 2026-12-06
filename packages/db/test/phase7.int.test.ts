/**
 * Phase 7 alert engine on a real database (spec §14):
 * - late → ladder steps at +0 (guard), +10 (supervisor, turns red), +30 (ops + owner), each once;
 * - absent → the booking becomes no-show, "late" closes; clocking in closes "late";
 * - SOS repeats every 5 min until acknowledged (max 3); emergencies ignore the allowance;
 * - many alerts for one person in one run → one message; running twice never tells anyone twice;
 * - the allowance, the owner's 80 % / 100 % emails, WhatsApp → SMS → email fallback, wellness checks;
 * - another company's alerts are never touched.
 */
import { TenantSettings } from "@guardops/shared";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db, newId, withTenant } from "../src/client";
import {
  fallbackFor,
  markSent,
  queueGuardPush,
  queueTestMessage,
  recordDelivery,
  runAlertTick,
  tenantsWithAlertWork,
  wellnessAnswered,
} from "../src/jobs/alerts";
import { hasDocker, startTestDb, type TestDb } from "./support/pg";

const MIN = 60_000;
const ALL = { push: true, webpush: true, whatsapp: true, sms: true, email: true };
const NO_SMS = { ...ALL, sms: false };

describe.skipIf(!hasDocker)("Phase 7 alert engine", () => {
  let db: TestDb;
  let appDb: Db;
  let platformDb: Db;
  const pools: pg.Pool[] = [];
  const T0 = new Date("2026-12-07T07:00:00Z"); // shift start
  const at = (min: number) => new Date(T0.getTime() + min * MIN);
  const q = (sql: string, params: unknown[] = []) => db.admin.query(sql, params);
  const square = `ST_GeomFromText('POLYGON((-13.231 8.465, -13.230 8.465, -13.230 8.466, -13.231 8.466, -13.231 8.465))', 4326)`;

  interface Company {
    tenantId: string;
    siteId: string;
    supId: string;
    opsId: string;
    ownerId: string;
  }

  async function company(slug: string, settings: unknown = {}, quota = 1000): Promise<Company> {
    const c = {
      tenantId: newId(),
      siteId: newId(),
      supId: newId(),
      opsId: newId(),
      ownerId: newId(),
    };
    await q(
      `insert into tenants (id, name, slug, country, timezone, currency, settings, message_quota_monthly)
       values ($1, $2, $3, 'SL', 'Africa/Freetown', 'SLE', $4, $5)`,
      [c.tenantId, slug, `${slug}-${c.tenantId.slice(-6)}`, TenantSettings.parse(settings), quota],
    );
    await q(
      `insert into sites (id, tenant_id, name, timezone, geofence, center)
       values ($1, $2, 'Aberdeen Bank', 'Africa/Freetown', ${square}, ST_SetSRID(ST_MakePoint(-13.2305, 8.4655), 4326))`,
      [c.siteId, c.tenantId],
    );
    const staff = [
      [c.supId, "SUPERVISOR", "Sup Sesay", "+23276000001", "sup@x.test"],
      [c.opsId, "OPS_MANAGER", "Ops Kamara", "+23276000002", "ops@x.test"],
      [c.ownerId, "OWNER", "Owner Bangura", "+23276000003", "owner@x.test"],
    ];
    for (const [id, role, name, phone, email] of staff) {
      await q(
        `insert into users (id, tenant_id, role, full_name, phone, email, whatsapp_opt_in_at)
         values ($1, $2, $3, $4, $5, $6, now())`,
        [id, c.tenantId, role, name, phone, `${slug}.${email}`],
      );
    }
    await q(
      `insert into user_site_scopes (id, tenant_id, user_id, site_id) values ($1, $2, $3, $4)`,
      [newId(), c.tenantId, c.supId, c.siteId],
    );
    return c;
  }

  /** A guard booked from T0 for 12 h, with an app push token. */
  async function booking(c: Company, opts: { start?: Date; name?: string } = {}) {
    const start = opts.start ?? T0;
    const end = new Date(start.getTime() + 12 * 3600_000);
    const [shiftId, guardId, assignmentId] = [newId(), newId(), newId()];
    await q(
      `insert into shifts (id, tenant_id, site_id, start_at, end_at) values ($1, $2, $3, $4, $5)`,
      [shiftId, c.tenantId, c.siteId, start, end],
    );
    await q(
      `insert into users (id, tenant_id, role, full_name, home_site_id) values ($1, $2, 'GUARD', $3, $4)`,
      [guardId, c.tenantId, opts.name ?? "Fatmata Kamara", c.siteId],
    );
    await q(
      `insert into devices (id, tenant_id, user_id, platform, push_token, push_token_at)
       values ($1, $2, $3, 'android', $4, now())`,
      [newId(), c.tenantId, guardId, `ExponentPushToken[${guardId.slice(-8)}]`],
    );
    await q(
      `insert into shift_assignments (id, tenant_id, shift_id, guard_id, start_at, end_at)
       values ($1, $2, $3, $4, $5, $6)`,
      [assignmentId, c.tenantId, shiftId, guardId, start, end],
    );
    return { assignmentId, guardId, shiftId };
  }

  const settingsOf = async (c: Company) =>
    TenantSettings.parse(
      (await q(`select settings from tenants where id = $1`, [c.tenantId])).rows[0].settings,
    );
  /** One scheduler run; like the worker, everything queued is then marked sent (unless `send: false`). */
  const tick = async (c: Company, now: Date, available = ALL, alertId?: string, send = true) =>
    withTenant(appDb, c.tenantId, async (tx) => {
      const r = await runAlertTick(tx, c.tenantId, await settingsOf(c), available, now, {
        alertId,
      });
      if (send) {
        for (const o of r.outgoing)
          await markSent(tx, o.logIds, { ok: true, providerId: null }, now);
      }
      return r;
    });
  const alertOf = async (assignmentId: string, kind: string) =>
    (await q(`select * from alerts where assignment_id = $1 and kind = $2`, [assignmentId, kind]))
      .rows[0];
  const logsOf = async (alertId: string) =>
    (
      await q(
        `select user_id, channel, step, status, template, billable from notifications_log
         where alert_id = $1 order by step, channel, user_id`,
        [alertId],
      )
    ).rows;

  beforeAll(async () => {
    db = await startTestDb();
    const a = createDb({ connectionString: db.appUrl, max: 4 });
    const p = createDb({ connectionString: db.platformUrl, max: 2 });
    appDb = a.db;
    platformDb = p.db;
    pools.push(a.pool, p.pool);
  });
  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    await db?.stop();
  });

  it("late: guard at +0, supervisor at +10 (turns red), ops and owner at +30 — each exactly once", async () => {
    const c = await company("late");
    const { assignmentId, guardId } = await booking(c);
    expect((await tick(c, at(4))).steps).toBe(0); // not late yet (5 min)

    const r0 = await tick(c, at(5));
    expect(r0.attendance.late).toBe(1);
    expect(r0.outgoing).toEqual([
      expect.objectContaining({
        userId: guardId,
        channel: "push",
        to: expect.stringMatching(/^ExponentPushToken/),
      }),
    ]);
    expect(r0.outgoing[0]!.message.body).toContain("Clock in now");
    let a = await alertOf(assignmentId, "late");
    expect(a).toMatchObject({ priority: "low", status: "open", step: 1 });

    // Every minute in between: nothing new.
    for (let m = 6; m < 15; m++) expect((await tick(c, at(m))).outgoing).toEqual([]);
    const r10 = await tick(c, at(15));
    expect(r10.outgoing.map((o) => [o.userId, o.channel])).toEqual([[c.supId, "whatsapp"]]);
    expect(r10.outgoing[0]!.message.body).toBe(
      "Fatmata Kamara has not clocked in at Aberdeen Bank (15 min late)",
    );
    a = await alertOf(assignmentId, "late");
    expect(a.priority).toBe("high");

    for (let m = 16; m < 35; m++) expect((await tick(c, at(m))).outgoing).toEqual([]);
    const r30 = await tick(c, at(35));
    expect(r30.outgoing.map((o) => o.userId).sort()).toEqual([c.opsId, c.ownerId].sort());
    a = await alertOf(assignmentId, "late");
    expect(a.next_step_at).toBeNull();

    // Running the same minute again (a second worker, a retry) tells nobody twice.
    expect((await tick(c, at(35))).outgoing).toEqual([]);
    const logs = await logsOf(a.id);
    expect(logs.map((l) => [l.step, l.channel])).toEqual([
      [0, "push"],
      [1, "whatsapp"],
      [2, "whatsapp"],
      [2, "whatsapp"],
    ]);
    expect(a.timeline.map((e: { type: string }) => e.type)).toEqual([
      "raised",
      "step",
      "step",
      "step",
    ]);
  });

  it("absent: the booking becomes no-show, 'late' closes, one absent alert", async () => {
    const c = await company("absent");
    const { assignmentId } = await booking(c);
    await tick(c, at(5));
    const r = await tick(c, at(120));
    expect(r.attendance.absent).toBe(1);
    expect(
      (await q(`select status from shift_assignments where id = $1`, [assignmentId])).rows[0]
        .status,
    ).toBe("no_show");
    expect((await alertOf(assignmentId, "late")).status).toBe("resolved");
    const absent = await alertOf(assignmentId, "absent");
    expect(absent.status).toBe("open");
    expect(r.outgoing.map((o) => o.userId).sort()).toEqual([c.supId, c.opsId].sort());
    expect(r.outgoing[0]!.message.body).toContain("is absent");
    expect((await tick(c, at(121))).attendance.absent).toBe(0); // never twice
  });

  it("clocking in closes 'late' and stops its ladder", async () => {
    const c = await company("arrives");
    const { assignmentId } = await booking(c);
    await tick(c, at(5));
    await q(`update shift_assignments set status = 'on_duty' where id = $1`, [assignmentId]);
    const r = await tick(c, at(15));
    expect(r.attendance.resolved).toBe(1);
    expect(r.outgoing).toEqual([]);
    const a = await alertOf(assignmentId, "late");
    expect(a).toMatchObject({ status: "resolved", next_step_at: null });
    expect(a.data.closedBy).toBe("clocked_in");
  });

  it("many late guards → one summary message per person", async () => {
    const c = await company("digest");
    for (const name of ["Abu Sesay", "Hawa Turay", "Musa Koroma"]) await booking(c, { name });
    await tick(c, at(5));
    const r = await tick(c, at(15));
    expect(r.steps).toBe(3);
    expect(r.outgoing).toHaveLength(1);
    expect(r.outgoing[0]).toMatchObject({ userId: c.supId, channel: "whatsapp" });
    expect(r.outgoing[0]!.logIds).toHaveLength(3);
    expect(r.outgoing[0]!.message.body).toBe(
      "3 new alerts: 3 × not clocked in. Open the Alerts page.",
    );
  });

  it("SOS: at once, repeats every 5 min (max 3), stops when acknowledged", async () => {
    const c = await company("sos");
    const { assignmentId, guardId } = await booking(c);
    const alertId = newId();
    await q(
      `insert into alerts (id, tenant_id, kind, priority, site_id, guard_id, assignment_id, created_at, next_step_at)
       values ($1, $2, 'sos', 'high', $3, $4, $5, $6, $6)`,
      [alertId, c.tenantId, c.siteId, guardId, assignmentId, at(60)],
    );
    await q(`update shift_assignments set status = 'on_duty' where id = $1`, [assignmentId]);
    const r = await tick(c, at(60), ALL, alertId);
    expect(r.outgoing.map((o) => o.userId).sort()).toEqual([c.supId, c.opsId].sort());
    expect(r.outgoing[0]!.message.title).toBe("🚨 SOS");
    expect((await tick(c, at(64))).outgoing).toEqual([]);
    expect((await tick(c, at(65))).outgoing).toHaveLength(2); // repeat 1
    await q(`update alerts set status = 'acknowledged', next_step_at = null where id = $1`, [
      alertId,
    ]);
    expect((await tick(c, at(70))).outgoing).toEqual([]);
    expect((await logsOf(alertId)).map((l) => l.step)).toEqual([0, 0, 1, 1]);
  });

  it("the allowance: paid channels stop at the cap (email instead), SOS still goes; owner emailed once", async () => {
    const c = await company("quota", {}, 2);
    const g1 = await booking(c, { name: "One" });
    await tick(c, at(5));
    // Step 2 of "late" tells ops + owner: 2 WhatsApp = the cap.
    await tick(c, at(15)); // supervisor: 1
    const r = await tick(c, at(35)); // ops (2 = cap reached), owner → email
    const ch = r.outgoing
      .filter((o) => o.logIds.length && o.message.body.includes("One"))
      .map((o) => o.channel)
      .sort();
    expect(ch).toEqual(["email", "whatsapp"]);
    const owners = r.outgoing.filter((o) => /WhatsApp\/SMS/.test(o.message.body));
    expect(owners.map((o) => o.message.body)).toEqual([
      expect.stringContaining("has used 2 of its 2"),
      expect.stringContaining("all 2"),
    ]);
    // An SOS after the cap still goes by WhatsApp.
    const alertId = newId();
    // Due at an explicit time: the default `now()` (microseconds, database clock) could be later
    // than a JS `new Date()` taken in the same millisecond, which made this step flaky.
    await q(
      `insert into alerts (id, tenant_id, kind, priority, site_id, guard_id, assignment_id, next_step_at)
       values ($1, $2, 'sos', 'high', $3, $4, $5, $6)`,
      [alertId, c.tenantId, c.siteId, g1.guardId, g1.assignmentId, at(35)],
    );
    const s = await tick(c, at(35), ALL, alertId);
    expect(s.outgoing.map((o) => o.channel)).toEqual(["whatsapp", "whatsapp"]);
    // The owner's warnings are sent once a month only.
    const again = await tick(c, at(36));
    expect(again.outgoing.filter((o) => /WhatsApp\/SMS/.test(o.message.body))).toEqual([]);
  });

  it("fallback: a failed WhatsApp goes by SMS, then email", async () => {
    const c = await company("fallback");
    const { assignmentId } = await booking(c);
    await tick(c, at(5));
    const r = await tick(c, at(15), ALL, undefined, false);
    const wa = r.outgoing[0]!;
    await withTenant(appDb, c.tenantId, (tx) =>
      markSent(tx, wa.logIds, { ok: false, error: "not on WhatsApp" }, at(15)),
    );
    const sms = await withTenant(appDb, c.tenantId, (tx) =>
      fallbackFor(tx, c.tenantId, wa.logIds[0]!, ALL, at(16)),
    );
    expect(sms).toMatchObject({ channel: "sms", to: "+23276000001" });
    await withTenant(appDb, c.tenantId, (tx) =>
      markSent(tx, sms!.logIds, { ok: false, error: "undelivered" }, at(16)),
    );
    const email = await withTenant(appDb, c.tenantId, (tx) =>
      fallbackFor(tx, c.tenantId, sms!.logIds[0]!, ALL, at(17)),
    );
    expect(email).toMatchObject({ channel: "email" });
    expect(
      await withTenant(appDb, c.tenantId, (tx) =>
        fallbackFor(tx, c.tenantId, email!.logIds[0]!, ALL, at(18)),
      ),
    ).toBeNull();
    // With no SMS company set up, WhatsApp falls straight back to email.
    const c2 = await company("nosms");
    await booking(c2);
    await tick(c2, at(5), NO_SMS);
    const w2 = (await tick(c2, at(15), NO_SMS, undefined, false)).outgoing[0]!;
    await withTenant(appDb, c2.tenantId, (tx) =>
      markSent(tx, w2.logIds, { ok: false, error: "x" }, at(15)),
    );
    const e2 = await withTenant(appDb, c2.tenantId, (tx) =>
      fallbackFor(tx, c2.tenantId, w2.logIds[0]!, NO_SMS, at(16)),
    );
    expect(e2?.channel).toBe("email");
    expect(assignmentId).toBeTruthy();
  });

  it("wellness: no answer in time → one emergency alert; answering closes it", async () => {
    const c = await company("wellness", {
      alerts: { wellness: { enabled: true, everyMinutes: 60, answerMinutes: 5 } },
    });
    const { assignmentId, guardId } = await booking(c);
    await q(`update shift_assignments set status = 'on_duty' where id = $1`, [assignmentId]);
    await q(
      `insert into shift_presence (assignment_id, tenant_id, guard_id, site_id, start_at, end_at, clocked_in_at,
         grace_min, lost_min, buffer_m, upload_s, answer_min)
       values ($1, $2, $3, $4, $5, $6, $5, 5, 10, 20, 120, 3)`,
      [assignmentId, c.tenantId, guardId, c.siteId, T0, at(720)],
    );
    expect((await tick(c, at(64))).wellness).toBe(0);
    const r = await tick(c, at(65));
    expect(r.wellness).toBe(1);
    expect(r.outgoing.map((o) => o.userId).sort()).toEqual([c.supId, c.opsId].sort());
    expect((await tick(c, at(66))).wellness).toBe(0);
    const closed = await withTenant(appDb, c.tenantId, (tx) =>
      wellnessAnswered(tx, assignmentId, at(67), at(67)),
    );
    expect(closed).toBe(1);
    expect((await alertOf(assignmentId, "wellness_missed")).status).toBe("resolved");
  });

  it("the scheduler finds companies with work; a company's run never touches another's alerts", async () => {
    const a = await company("iso-a");
    const b = await company("iso-b");
    const ba = await booking(b);
    const ids = await tenantsWithAlertWork(platformDb, at(5));
    expect(ids).toEqual(expect.arrayContaining([b.tenantId]));
    await tick(a, at(5));
    expect(await alertOf(ba.assignmentId, "late")).toBeUndefined();
    await tick(b, at(5));
    expect(await alertOf(ba.assignmentId, "late")).toBeDefined();
  });

  it("guard pushes: one per guard per job, a retried job tells nobody twice; no token → recorded skip", async () => {
    const c = await company("gpush");
    const g = await booking(c);
    const [noToken] = [newId()];
    await q(
      `insert into users (id, tenant_id, role, full_name) values ($1, $2, 'GUARD', 'No Phone')`,
      [noToken, c.tenantId],
    );
    const push = (now: Date) =>
      withTenant(appDb, c.tenantId, (tx) =>
        queueGuardPush(
          tx,
          c.tenantId,
          {
            key: "job-1",
            userIds: [g.guardId, noToken],
            kind: "replacement",
            data: { site: "Aberdeen Bank" },
          },
          ALL,
          now,
        ),
      );
    const first = await push(at(0));
    expect(first).toHaveLength(1);
    expect(first[0]!.message.body).toBe(
      "You are asked to cover a shift at Aberdeen Bank. Open the app.",
    );
    expect(await push(at(1))).toHaveLength(0);
    const rows = (
      await q(
        `select user_id, status, skip_reason from notifications_log where tenant_id = $1 order by status`,
        [c.tenantId],
      )
    ).rows;
    expect(rows).toEqual([
      { user_id: g.guardId, status: "queued", skip_reason: null },
      { user_id: noToken, status: "skipped", skip_reason: "no_push_token" },
    ]);
  });

  it("test message: every channel the person can get; counts towards the allowance", async () => {
    const c = await company("testmsg");
    const out = await withTenant(appDb, c.tenantId, (tx) =>
      queueTestMessage(tx, c.tenantId, c.supId, "t1", NO_SMS, at(0)),
    );
    expect(out.map((o) => o.channel).sort()).toEqual(["email", "whatsapp"]);
    const billable = (
      await q(`select count(*)::int n from notifications_log where tenant_id = $1 and billable`, [
        c.tenantId,
      ])
    ).rows[0].n;
    expect(billable).toBe(1);
  });

  it("delivery reports only move forward; a late 'failed' asks for the fallback", async () => {
    const c = await company("dlr");
    const out = await withTenant(appDb, c.tenantId, (tx) =>
      queueTestMessage(tx, c.tenantId, c.supId, "t2", ALL, at(0)),
    );
    const wa = out.find((o) => o.channel === "whatsapp")!;
    const status = async () =>
      (await q(`select status from notifications_log where id = $1`, [wa.logIds[0]])).rows[0]
        .status;
    const report = (s: "sent" | "delivered" | "read" | "failed") =>
      withTenant(appDb, c.tenantId, (tx) =>
        recordDelivery(tx, wa.logIds, s, "undeliverable", at(1)),
      );
    await withTenant(appDb, c.tenantId, (tx) =>
      markSent(tx, wa.logIds, { ok: true, providerId: "wamid.1" }, at(0)),
    );
    await report("read");
    await report("delivered");
    expect(await status()).toBe("read");
    expect(await report("failed")).toEqual(wa.logIds);
    expect(await status()).toBe("failed");
    expect(await report("failed")).toEqual([]);
  });
});
