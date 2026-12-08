/**
 * Phase 8 end to end (real DB + Redis): the Pay page, a guard's month, closing a month, exports and
 * payslip PDFs, leave / holidays / adjustments / waivers, corrections after a month is closed, the
 * guard's My Pay and "Ask about my pay", reports, and the client portal — with who may see what.
 * The pay maths itself is tested in packages/shared (table-driven) and packages/db (engine).
 */
import { drainPayDirty, newId, seedDemo, type SimGuardKey, withTenant } from "@guardops/db";
import { HEADER_APP_VERSION } from "@guardops/shared";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Actor, client, dockerAvailable, type Stack, startStack } from "./support/harness.js";

const pad = (n: number) => String(n).padStart(2, "0");

describe.skipIf(!dockerAvailable)("Phase 8 pay, reports and client portal API", () => {
  let stack: Stack;
  let api: ReturnType<typeof client>;
  let tenantId: string;
  let owner: Actor;
  let sup: Actor;
  let clientActor: Actor;
  let guards: SimGuardKey[];
  let prev: string;
  let cur: string;
  const q = (sql: string, p: unknown[] = []) => stack.admin.query(sql, p);
  const drain = async () => {
    for (let i = 0; i < 50; i++) {
      const r = await withTenant(stack.appDb, tenantId, (tx) =>
        drainPayDirty(tx, tenantId, new Date(), 5000),
      );
      if (r.months === 0) return;
    }
  };

  async function phone(g: SimGuardKey) {
    const login = await request(stack.http)
      .post("/v1/auth/guard/login")
      .set(HEADER_APP_VERSION, "1.0.0")
      .send({ tenantId, deviceId: g.deviceId, pin: "2468" })
      .expect(200);
    const token = login.body.accessToken as string;
    return (method: "get" | "post", url: string, body?: object) =>
      request(stack.http)
        [method](url)
        .set("authorization", `Bearer ${token}`)
        .set(HEADER_APP_VERSION, "1.0.0")
        .send(body);
  }

  beforeAll(async () => {
    stack = await startStack();
    api = client(stack);
    const now = new Date();
    const today = { y: now.getUTCFullYear(), m: now.getUTCMonth() + 1 };
    const last = today.m === 1 ? { y: today.y - 1, m: 12 } : { y: today.y, m: today.m - 1 };
    prev = `${last.y}-${pad(last.m)}`;
    cur = `${today.y}-${pad(today.m)}`;
    const daysInLast = new Date(Date.UTC(today.y, today.m - 1, 0)).getUTCDate();
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_PLATFORM_URL });
    const seeded = await seedDemo(pool, {
      guards: 10,
      sites: 3,
      daysBack: now.getUTCDate() - 1 + daysInLast,
      daysAhead: 3,
      slug: "phase8",
      ownerEmail: "owner@phase8.test",
      ownerPassword: "a-long-demo-password",
      pin: "2468",
      dataKey: process.env.AUTH_DATA_KEY!,
      seed: 8,
      closePreviousMonth: true,
      clientEmail: "client@phase8.test",
    });
    await pool.end();
    tenantId = seeded.tenantId;
    guards = seeded.sim.guards;
    await drain();
    owner = new Actor();
    await api.webLogin(owner, "/v1/auth", "owner@phase8.test", "a-long-demo-password");
    clientActor = new Actor();
    await api.webLogin(clientActor, "/v1/auth", "client@phase8.test", "a-long-demo-password");
    await api
      .send(owner, "post", "/v1/users/invitations", {
        email: "sup@phase8.test",
        fullName: "Supervisor Sia",
        role: "SUPERVISOR",
      })
      .expect(201);
    await api.acceptInvite("sup@phase8.test", "Supervisor Sia", "supervisor password 1");
    sup = new Actor();
    await api.webLogin(sup, "/v1/auth", "sup@phase8.test", "supervisor password 1");
    const users = await api.get(owner, "/v1/users").expect(200);
    const supId = (users.body.items ?? users.body).find(
      (u: { email: string }) => u.email === "sup@phase8.test",
    ).id as string;
    await api
      .send(owner, "put", `/v1/users/${supId}/sites`, { siteIds: [guards[0]!.siteId] })
      .expect(200);
  }, 600_000);

  afterAll(async () => {
    await stack?.stop();
  });

  // ── the Pay page ──────────────────────────────────────────────────────────────────────────

  it("shows the closed month from its payslips", async () => {
    const r = await api.get(owner, `/v1/pay/periods/${prev}`).expect(200);
    expect(r.body.status).toBe("locked");
    expect(r.body.rows).toHaveLength(10);
    const sum = r.body.rows.reduce(
      (s: bigint, x: { netMinor: string }) => s + BigInt(x.netMinor),
      0n,
    );
    expect(r.body.totals.netMinor).toBe(sum.toString());
    expect(r.body.rows.every((x: { payslipId: string }) => x.payslipId)).toBe(true);
  });

  it("shows this month from the running totals (an estimate until it ends)", async () => {
    const r = await api.get(owner, `/v1/pay/periods/${cur}`).expect(200);
    expect(r.body.status).toBe("open");
    expect(r.body.rows).toHaveLength(10);
    expect(r.body.queued).toBe(0);
    expect(r.body.rows.every((x: { workingOut: boolean }) => !x.workingOut)).toBe(true);
    const f = await api.get(owner, `/v1/pay/periods/${cur}?show=estimate`).expect(200);
    expect(f.body.rows.length).toBeGreaterThan(0);
  });

  it("explains one guard's month line by line, with a calendar", async () => {
    const g = guards[0]!.guardId;
    const r = await api.get(owner, `/v1/pay/periods/${prev}/staff/${g}`).expect(200);
    expect(r.body.pay.ok).toBe(true);
    const lines = r.body.pay.lines as { amountMinor: string }[];
    expect(lines.reduce((s, l) => s + BigInt(l.amountMinor), 0n).toString()).toBe(
      r.body.pay.netMinor,
    );
    expect(r.body.shifts.length).toBeGreaterThan(10);
    expect(r.body.staff.payoutProvider).toMatch(/Orange Money|Afrimoney/);
    await api.get(owner, `/v1/pay/periods/2026-13/staff/${g}`).expect(400);
  });

  it("preview shows the reconciliation; a closed month cannot be closed again", async () => {
    const r = await api.get(owner, `/v1/pay/periods/${cur}/preview`).expect(200);
    expect(r.body.reconciliation.mismatched).toEqual([]);
    expect(r.body.reconciliation.missing).toEqual([]);
    expect(r.body.reconciliation.matched).toBe(10);
    await api.send(owner, "post", `/v1/pay/periods/${prev}/lock`, { confirm: true }).expect(409);
    await api.send(owner, "post", `/v1/pay/periods/${cur}/lock`, {}).expect(400);
  });

  // ── exports and payslips ─────────────────────────────────────────────────────────────────

  it("exports payroll and the payout sheet for a closed month only", async () => {
    const csv = await api
      .get(owner, `/v1/pay/periods/${prev}/export?kind=payroll&format=csv`)
      .expect(200);
    expect(csv.headers["content-type"]).toContain("text/csv");
    expect(csv.text.split("\r\n")[0]).toContain("Take-home");
    expect(csv.text.trim().split("\r\n")).toHaveLength(11);
    const payout = await api
      .get(owner, `/v1/pay/periods/${prev}/export?kind=payout&format=csv`)
      .expect(200);
    expect(payout.text).toMatch(/Orange Money|Afrimoney/);
    const xlsx = await api
      .get(owner, `/v1/pay/periods/${prev}/export?kind=payout&format=xlsx`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect((xlsx.body as Buffer).subarray(0, 2).toString()).toBe("PK");
    await api.get(owner, `/v1/pay/periods/${cur}/export?kind=payroll&format=csv`).expect(409);
    const audit = await q(
      `select count(*)::int n from audit_logs where tenant_id = $1 and action = 'pay.exported'`,
      [tenantId],
    );
    expect(audit.rows[0].n).toBe(3);
  });

  it("downloads a payslip PDF", async () => {
    const [slip] = (await q(`select id from payslips where tenant_id = $1 limit 1`, [tenantId]))
      .rows;
    const r = await api
      .get(owner, `/v1/pay/payslips/${slip.id}/pdf`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect(r.headers["content-type"]).toBe("application/pdf");
    expect((r.body as Buffer).subarray(0, 5).toString()).toBe("%PDF-");
  });

  // ── leave, holidays, adjustments, waivers ────────────────────────────────────────────────

  it("leave marks the guard's booked shifts, and cancelling puts them back", async () => {
    const g = guards[1]!.guardId;
    const [a] = (
      await q(
        `select id, to_char(start_at, 'YYYY-MM-DD') d from shift_assignments
          where guard_id = $1 and status = 'scheduled' and start_at > now() order by start_at limit 1`,
        [g],
      )
    ).rows;
    const r = await api
      .send(owner, "post", "/v1/pay/leave", {
        userId: g,
        startDate: a.d,
        endDate: a.d,
        kind: "sick",
      })
      .expect(201);
    expect(r.body.shiftsOnLeave).toBe(1);
    expect(
      (await q(`select status from shift_assignments where id = $1`, [a.id])).rows[0].status,
    ).toBe("on_leave");
    await api
      .send(owner, "post", "/v1/pay/leave", {
        userId: g,
        startDate: a.d,
        endDate: a.d,
        kind: "annual",
      })
      .expect(400);
    const list = await api.get(owner, `/v1/pay/leave?userId=${g}`).expect(200);
    expect(list.body[0]).toMatchObject({ kind: "sick", paid: true });
    await api.send(owner, "delete", `/v1/pay/leave/${r.body.id}`).expect(200);
    expect(
      (await q(`select status from shift_assignments where id = $1`, [a.id])).rows[0].status,
    ).toBe("scheduled");
  });

  it("public holidays: add, no duplicates, remove", async () => {
    const date = `${cur}-15`;
    const r = await api
      .send(owner, "post", "/v1/pay/holidays", { date, name: "Test holiday" })
      .expect(201);
    await api.send(owner, "post", "/v1/pay/holidays", { date, name: "Again" }).expect(400);
    const list = await api.get(owner, `/v1/pay/holidays?year=${cur.slice(0, 4)}`).expect(200);
    expect(list.body.map((h: { date: string }) => h.date)).toContain(date);
    await api.send(owner, "delete", `/v1/pay/holidays/${r.body.id}`).expect(200);
  });

  it("adjustments: typed amounts, instalments, never in a closed month; cancel with a reason", async () => {
    const g = guards[2]!.guardId;
    const r = await api
      .send(owner, "post", "/v1/pay/adjustments", {
        userId: g,
        kind: "loan",
        amount: "1,200.50",
        instalments: 3,
        startPeriod: cur,
        description: "Phone loan",
      })
      .expect(201);
    expect(r.body).toMatchObject({ direction: "deduct", totalMinor: "120050" });
    await api
      .send(owner, "post", "/v1/pay/adjustments", {
        userId: g,
        kind: "bonus",
        amount: "abc",
        startPeriod: cur,
        description: "x",
      })
      .expect(400);
    await api
      .send(owner, "post", "/v1/pay/adjustments", {
        userId: g,
        kind: "bonus",
        amount: "10",
        startPeriod: prev,
        description: "Too late",
      })
      .expect(400);
    await drain();
    const m = await api.get(owner, `/v1/pay/periods/${cur}/staff/${g}`).expect(200);
    const line = m.body.pay.lines.find((l: { code: string }) => l.code === "ADJUSTMENT_DEDUCT");
    expect(line.amountMinor).toBe("-40016");
    await api
      .send(owner, "post", `/v1/pay/adjustments/${r.body.id}/cancel`, { reason: "Paid back" })
      .expect(200);
    await api
      .send(owner, "post", `/v1/pay/adjustments/${r.body.id}/cancel`, { reason: "Again" })
      .expect(404);
  });

  it("waivers: a reason, once per rule; the line stays at 0 with the reason", async () => {
    const g = guards[3]!.guardId;
    const [a] = (
      await q(
        `select id from shift_assignments where guard_id = $1 and start_at < now() and status <> 'cancelled'
          order by start_at desc limit 1`,
        [g],
      )
    ).rows;
    await q(`update shift_assignments set status = 'no_show' where id = $1`, [a.id]);
    const w = await api
      .send(owner, "post", "/v1/pay/waivers", {
        assignmentId: a.id,
        rule: "absent",
        reason: "Hospital note",
      })
      .expect(201);
    await api
      .send(owner, "post", "/v1/pay/waivers", {
        assignmentId: a.id,
        rule: "absent",
        reason: "Twice",
      })
      .expect(409);
    const month = (
      await q(`select to_char(start_at, 'YYYY-MM') m from shift_assignments where id = $1`, [a.id])
    ).rows[0].m;
    await drain();
    if (month === cur) {
      const m = await api.get(owner, `/v1/pay/periods/${cur}/staff/${g}`).expect(200);
      const line = m.body.pay.lines.find((l: { assignmentId: string }) => l.assignmentId === a.id);
      expect(line.waived.reason).toBe("Hospital note");
      expect(line.amountMinor).toBe("0");
    }
    await api.send(owner, "post", `/v1/pay/waivers/${w.body.id}/revoke`, {}).expect(200);
  });

  it("a change to the closed month becomes a correction next month", async () => {
    const g = guards[4]!.guardId;
    const [a] = (
      await q(
        `select id from shift_assignments where guard_id = $1 and status = 'completed'
          and to_char(start_at, 'YYYY-MM') = $2 limit 1`,
        [g, prev],
      )
    ).rows;
    await q(`update shift_assignments set status = 'no_show' where id = $1`, [a.id]);
    await drain();
    const r = await api.get(owner, `/v1/pay/adjustments?userId=${g}`).expect(200);
    const c = r.body.find((x: { kind: string }) => x.kind === "correction");
    expect(c).toMatchObject({
      direction: "deduct",
      sourcePeriod: prev,
      startPeriod: cur,
      cancelledAt: null,
    });
    // A correction is the system's: it cannot be cancelled by hand.
    await api
      .send(owner, "post", `/v1/pay/adjustments/${c.id}/cancel`, { reason: "Not allowed" })
      .expect(404);
  });

  it("payout details are pay data: payroll roles only", async () => {
    const g = guards[5]!.guardId;
    await api
      .send(owner, "put", `/v1/pay/staff/${g}/payout`, {
        payoutMethod: "bank",
        payoutProvider: "Rokel Commercial Bank",
        payoutAccount: "0011223344",
      })
      .expect(200);
    const r = await api.get(owner, `/v1/pay/staff/${g}/payout`).expect(200);
    expect(r.body).toEqual({
      payoutMethod: "bank",
      payoutProvider: "Rokel Commercial Bank",
      payoutAccount: "0011223344",
    });
    const audit = await q(
      `select data from audit_logs where tenant_id = $1 and action = 'pay.payout_updated'`,
      [tenantId],
    );
    expect(JSON.stringify(audit.rows[0].data)).not.toContain("0011223344");
  });

  // ── who may see pay ──────────────────────────────────────────────────────────────────────

  it("supervisors and client contacts never see pay", async () => {
    await api.get(sup, `/v1/pay/periods/${cur}`).expect(403);
    await api.get(sup, `/v1/pay/adjustments`).expect(403);
    await api.get(clientActor, `/v1/pay/periods/${cur}`).expect(403);
    await api.get(owner, `/v1/portal/overview`).expect(403);
  });

  // ── the guard's own pay ──────────────────────────────────────────────────────────────────

  it("a guard sees and downloads only their own pay, and can ask about it", async () => {
    const call = await phone(guards[0]!);
    const r = await call("get", "/v1/me/pay").expect(200);
    expect(r.body.period).toBe(cur);
    expect(r.body.staff.id).toBe(guards[0]!.guardId);
    expect(r.body.staff.payoutAccount).toBeUndefined();
    expect(r.body.adjustments).toEqual([]);
    expect(r.body.payslips[0].period).toBe(prev);
    const old = await call("get", `/v1/me/pay?period=${prev}`).expect(200);
    expect(old.body.pay.payslipId).toBe(r.body.payslips[0].id);
    await call("get", `/v1/me/payslips/${r.body.payslips[0].id}/pdf`).expect(200);
    const [other] = (
      await q(`select id from payslips where tenant_id = $1 and user_id <> $2 limit 1`, [
        tenantId,
        guards[0]!.guardId,
      ])
    ).rows;
    await call("get", `/v1/me/payslips/${other.id}/pdf`).expect(404);
    await call("get", `/v1/pay/periods/${cur}`).expect(403);

    const ask = await call("post", "/v1/me/pay/questions", {
      period: prev,
      message: "Why was I paid less?",
    }).expect(201);
    const open = await api.get(owner, "/v1/pay/questions").expect(200);
    expect(open.body.map((x: { id: string }) => x.id)).toContain(ask.body.id);
    await api
      .send(owner, "post", `/v1/pay/questions/${ask.body.id}/answer`, { answer: "One absent day." })
      .expect(200);
    const again = await call("get", "/v1/me/pay").expect(200);
    expect(again.body.questions[0]).toMatchObject({ answer: "One absent day." });
  });

  // ── reports ──────────────────────────────────────────────────────────────────────────────

  it("reports by site, client and guard; supervisors only see their sites", async () => {
    const from = `${prev}-01`;
    const to = `${cur}-01`;
    const all = await api
      .get(owner, `/v1/reports/attendance?from=${from}&to=${to}&groupBy=site`)
      .expect(200);
    expect(all.body.rows).toHaveLength(3);
    const total = all.body.rows.reduce((s: number, r: { shifts: number }) => s + r.shifts, 0);
    expect(total).toBeGreaterThan(100);
    const byGuard = await api
      .get(owner, `/v1/reports/attendance?from=${from}&to=${to}&groupBy=guard`)
      .expect(200);
    expect(byGuard.body.rows).toHaveLength(10);
    await api.get(owner, `/v1/reports/attendance?from=${from}&to=${to}&groupBy=client`).expect(200);
    const mine = await api
      .get(sup, `/v1/reports/attendance?from=${from}&to=${to}&groupBy=site`)
      .expect(200);
    expect(mine.body.rows.map((r: { key: string }) => r.key)).toEqual([guards[0]!.siteId]);
    const csv = await api
      .get(owner, `/v1/reports/attendance?from=${from}&to=${to}&format=csv`)
      .expect(200);
    expect(csv.text.split("\r\n")[0]).toContain("Patrols %");
    await api.get(owner, `/v1/reports/attendance?from=${to}&to=${from}`).expect(400);
  });

  // ── the client portal ────────────────────────────────────────────────────────────────────

  it("a client contact sees only their client's sites, with names by default", async () => {
    const [cv] = (
      await q(`select client_id from users where tenant_id = $1 and role = 'CLIENT_VIEWER'`, [
        tenantId,
      ])
    ).rows;
    const own = (
      await q(`select id from sites where client_id = $1 order by name`, [cv.client_id])
    ).rows.map((r) => r.id);
    const o = await api.get(clientActor, "/v1/portal/overview").expect(200);
    expect(o.body.sites.map((s: { id: string }) => s.id).sort()).toEqual([...own].sort());
    expect(o.body.show).toEqual({ guardNames: true, photos: true });
    const from = `${prev}-01`;
    const h = await api
      .get(clientActor, `/v1/portal/history?from=${from}&to=${prev}-28`)
      .expect(200);
    expect(h.body.rows.every((r: { siteId: string }) => own.includes(r.siteId))).toBe(true);
    await api.get(clientActor, `/v1/portal/issues?from=${from}&to=${prev}-28`).expect(200);
    const pdf = await api
      .get(clientActor, `/v1/portal/report.pdf?date=${prev}-10`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect((pdf.body as Buffer).subarray(0, 5).toString()).toBe("%PDF-");
    await api.get(clientActor, `/v1/portal/history?from=${prev}-01&to=${cur}-28`).expect(200);
  });

  it("a contact switches the morning email off in the portal; the office can switch it back (D-121)", async () => {
    expect((await api.get(clientActor, "/v1/portal/emails").expect(200)).body).toEqual({
      email: "client@phase8.test",
      dailyReport: true,
    });
    await api.send(clientActor, "put", "/v1/portal/emails", { dailyReport: false }).expect(200);
    const [{ id, daily_report_off_at }] = (
      await q(
        `select id, daily_report_off_at from users where tenant_id = $1 and role = 'CLIENT_VIEWER'`,
        [tenantId],
      )
    ).rows;
    expect(daily_report_off_at).not.toBeNull();
    await api.send(clientActor, "put", "/v1/portal/emails", { dailyReport: "no" }).expect(400);

    // The office sees it on Settings → Users and can switch it back on; guards can't be switched.
    const list = await api.get(owner, "/v1/users?kind=web").expect(200);
    expect(list.body.items.find((u: { id: string }) => u.id === id).dailyReport).toBe(false);
    await api.send(owner, "put", `/v1/users/${id}/daily-report`, { dailyReport: true }).expect(200);
    const [{ id: guardId }] = (
      await q(`select id from users where tenant_id = $1 and role = 'GUARD' limit 1`, [tenantId])
    ).rows;
    await api
      .send(owner, "put", `/v1/users/${guardId}/daily-report`, { dailyReport: false })
      .expect(409);
    // A client contact can't change other people's settings.
    await api
      .send(clientActor, "put", `/v1/users/${id}/daily-report`, { dailyReport: false })
      .expect(403);

    const log = (
      await q(
        `select action, data from audit_logs where tenant_id = $1 and action like 'client_report.%' order by created_at`,
        [tenantId],
      )
    ).rows;
    expect(log.map((l: { action: string; data: { by: string } }) => [l.action, l.data.by])).toEqual(
      [
        ["client_report.emails_off", "contact"],
        ["client_report.emails_on", "office"],
      ],
    );
  });

  it("names and photos can be switched off for the portal", async () => {
    await q(
      `update tenants set settings = jsonb_set(settings, '{portal}', '{"showGuardNames": false, "showPhotos": false}') where id = $1`,
      [tenantId],
    );
    const o = await api.get(clientActor, "/v1/portal/overview").expect(200);
    expect(o.body.show).toEqual({ guardNames: false, photos: false });
    expect(o.body.onDuty.every((x: { guard: string | null }) => x.guard === null)).toBe(true);
    await q(`update tenants set settings = settings - 'portal' where id = $1`, [tenantId]);
  });

  it("guards agree again to the photo text before clients see their photo (D-093)", async () => {
    const g = guards[1]!;
    await q(`update users set photo_consent_version = 1 where id = $1`, [g.guardId]);
    const call = await phone(g);
    const t1 = await call("get", "/v1/me/today").expect(200);
    expect(t1.body.photoConsentVersion).toBe(1);
    await call("post", "/v1/me/consents/photo", { version: 1 }).expect(400);
    await call("post", "/v1/me/consents/photo", { version: 2 }).expect(200);
    const t2 = await call("get", "/v1/me/today").expect(200);
    expect(t2.body.photoConsentVersion).toBe(2);
    const [audit] = (
      await q(
        `select data from audit_logs where action = 'staff.photo_consent' and target_id = $1`,
        [g.guardId],
      )
    ).rows;
    expect(audit.data).toEqual({ version: 2 });
    // A client never sees the photo of a guard still on the old text.
    await q(`update users set photo_consent_version = 1 where tenant_id = $1 and role = 'GUARD'`, [
      tenantId,
    ]);
    const o = await api.get(clientActor, "/v1/portal/overview").expect(200);
    expect(o.body.onDuty.every((x: { photoUrl: string | null }) => x.photoUrl === null)).toBe(true);
    await q(`update users set photo_consent_version = 2 where tenant_id = $1 and role = 'GUARD'`, [
      tenantId,
    ]);
  });

  it("invites a client contact for one client", async () => {
    const [c] = (
      await q(`select id from clients where tenant_id = $1 order by name limit 1`, [tenantId])
    ).rows;
    await api
      .send(owner, "post", "/v1/users/invitations", {
        email: "contact2@phase8.test",
        fullName: "Client Two",
        role: "CLIENT_VIEWER",
        clientId: c.id,
      })
      .expect(201);
    await api
      .send(owner, "post", "/v1/users/invitations", {
        email: "contact3@phase8.test",
        fullName: "Client Three",
        role: "CLIENT_VIEWER",
        clientId: newId(),
      })
      .expect(400);
    await api.acceptInvite("contact2@phase8.test", "Client Two", "client password 12");
    const [u] = (await q(`select client_id, role from users where email = 'contact2@phase8.test'`))
      .rows;
    expect(u).toEqual({ client_id: c.id, role: "CLIENT_VIEWER" });
  });
});
