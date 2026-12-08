/**
 * The demo seed's closed pay month (Phase 8 "done when"): every guard has a payslip whose lines add up,
 * the running totals equal the payslips, and a full recompute from scratch gives the same money.
 */
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db, withTenant } from "../src/client";
import { computeGuardMonths, loadPayContext, payPopulation } from "../src/jobs/pay";
import { seedDemo, type SeedResult } from "../src/seed/demo";
import { hasDocker, startTestDb, type TestDb } from "./support/pg";

describe.skipIf(!hasDocker)("demo seed: closed pay month", () => {
  let db: TestDb;
  let pool: pg.Pool;
  let appDb: Db;
  let appPool: pg.Pool;
  let res: SeedResult;
  const now = new Date("2026-12-06T10:00:00Z");
  const q = async (sql: string, p: unknown[] = []) => (await db.admin.query(sql, p)).rows;

  beforeAll(async () => {
    db = await startTestDb();
    pool = new pg.Pool({ connectionString: db.platformUrl });
    const a = createDb({ connectionString: db.appUrl, max: 2 });
    appDb = a.db;
    appPool = a.pool;
    res = await seedDemo(pool, {
      guards: 30,
      sites: 4,
      daysBack: 36,
      daysAhead: 2,
      slug: "demo-pay",
      ownerEmail: "owner@demo-pay.test",
      ownerPassword: "a-long-demo-password",
      pin: "2468",
      dataKey: "test-data-key-0123456789abcdefghij",
      seed: 3,
      now,
      closePreviousMonth: true,
      clientEmail: "client@demo-pay.test",
      billingHistory: true,
    });
  }, 300_000);
  afterAll(async () => {
    await pool?.end();
    await appPool?.end();
    await db?.stop();
  });

  it("closes last month with a payslip for every guard", async () => {
    expect(res.closedPeriod).toBe("2026-11");
    const [period] = await q(
      `select status, totals from pay_periods where tenant_id = $1 and year = 2026 and month = 11`,
      [res.tenantId],
    );
    expect(period.status).toBe("locked");
    expect(period.totals.paid).toBe(30);
    const [{ n }] = await q(`select count(*)::int n from payslips where tenant_id = $1`, [
      res.tenantId,
    ]);
    expect(n).toBe(30);
  });

  it("every payslip's lines add up to its take-home pay", async () => {
    const bad = await q(
      `select ps.id from payslips ps
         join payroll_lines l on l.payslip_id = ps.id
        where ps.tenant_id = $1
        group by ps.id, ps.net_minor
       having sum(l.amount_minor) <> ps.net_minor`,
      [res.tenantId],
    );
    expect(bad).toEqual([]);
  });

  it("running totals = payslips = a full recompute, to the minor unit", async () => {
    const slips = await q(
      `select ps.user_id, ps.net_minor, rt.net_minor as running
         from payslips ps
         join pay_running_totals rt on rt.user_id = ps.user_id and rt.year = 2026 and rt.month = 11
        where ps.tenant_id = $1`,
      [res.tenantId],
    );
    expect(slips).toHaveLength(30);
    for (const s of slips) expect(s.running).toBe(s.net_minor);

    const fresh = await withTenant(appDb, res.tenantId, async (tx) => {
      const ctx = await loadPayContext(tx, res.tenantId);
      const p = { year: 2026, month: 11 };
      return computeGuardMonths(tx, ctx, await payPopulation(tx, ctx, p), p, now);
    });
    expect(fresh.size).toBe(30);
    for (const s of slips) {
      const r = fresh.get(s.user_id)!;
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.netMinor.toString()).toBe(s.net_minor);
    }
    // Something actually happened in the month: absences / lateness and the two adjustments.
    const codes = await q(
      `select distinct code from payroll_lines where tenant_id = $1 order by code`,
      [res.tenantId],
    );
    expect(codes.map((c) => c.code)).toEqual(
      expect.arrayContaining(["SALARY", "ADJUSTMENT_ADD", "ADJUSTMENT_DEDUCT"]),
    );
  });

  it("the advance's second instalment lands in the open month", async () => {
    const [adv] = await q(
      `select user_id from pay_adjustments where tenant_id = $1 and kind = 'advance'`,
      [res.tenantId],
    );
    const fresh = await withTenant(appDb, res.tenantId, async (tx) => {
      const ctx = await loadPayContext(tx, res.tenantId);
      return computeGuardMonths(tx, ctx, [adv.user_id], { year: 2026, month: 12 }, now);
    });
    const r = fresh.get(adv.user_id)!;
    expect(r.ok && r.lines.find((l) => l.code === "ADJUSTMENT_DEDUCT")?.amountMinor).toBe(-25000n);
  });

  it("adds a client contact tied to a client, and payout details for guards", async () => {
    const [cv] = await q(
      `select client_id from users where tenant_id = $1 and role = 'CLIENT_VIEWER'`,
      [res.tenantId],
    );
    expect(cv.client_id).toBeTruthy();
    const [{ n }] = await q(
      `select count(*)::int n from users where tenant_id = $1 and role = 'GUARD'
          and payout_method = 'mobile_money' and payout_account ~ '^0[37][06]\\d{6}$'`,
      [res.tenantId],
    );
    expect(n).toBe(30);
  });

  it("Phase 9: Premium plan, two months of usage, one paid invoice and one waiting", async () => {
    const [t] = await q(`select plan_code, status from tenants where id = $1`, [res.tenantId]);
    expect(t).toEqual({ plan_code: "premium", status: "active" });
    const [u] = await q(
      `select min(date)::text lo, max(date)::text hi, count(*)::int n,
              bool_and(billable) billable, min(active_guards) least
         from usage_daily where tenant_id = $1`,
      [res.tenantId],
    );
    // 1 Oct .. 5 Dec: every day once, all billable, never zero (made up before the rosters start).
    expect(u).toEqual({
      lo: "2026-10-01",
      hi: "2026-12-05",
      n: 66,
      billable: true,
      least: u.least,
    });
    expect(u.least).toBeGreaterThan(0);
    expect(res.invoices).toHaveLength(2);
    const inv = await q(
      `select number, year, month, status, total_minor::text total, paid_minor::text paid,
              due_at, currency, plan_code
         from invoices where tenant_id = $1 order by year, month`,
      [res.tenantId],
    );
    expect(inv.map((i) => [i.number, i.month, i.status])).toEqual([
      [res.invoices[0], 10, "paid"],
      [res.invoices[1], 11, "issued"],
    ]);
    expect(inv[0].paid).toBe(inv[0].total);
    expect(inv[1].paid).toBe("0");
    expect(inv[1].due_at.toISOString()).toBe("2026-12-15T09:00:00.000Z");
    expect(inv.every((i) => i.currency === "SLE" && i.plan_code === "premium")).toBe(true);
    // November's charge is the measured average × the Premium price (SLE 80.00 per guard).
    const [nov] = await q(
      `select sum(active_guards)::int gd from usage_daily
        where tenant_id = $1 and date >= '2026-11-01' and date < '2026-12-01'`,
      [res.tenantId],
    );
    const expected = (BigInt(nov.gd) * 8000n * 2n + 30n) / 60n; // round half-up of 8000 × gd ÷ 30
    expect(inv[1].total).toBe(expected.toString());
  });
});
