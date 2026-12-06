/**
 * Phase 8 pay on a real database (spec §11.4, D-089, D-090):
 * - the triggers mark guard-months in `pay_dirty`; the drain writes `pay_running_totals`;
 * - running totals equal the full recompute (reconciliation);
 * - waivers, leave and holidays flow through;
 * - closing a month writes payslips + lines (append-only) and locks it; later changes to that month
 *   become one correction in the next open month (and disappear again if undone);
 * - another company's months are never touched.
 */
import { TenantSettings } from "@guardops/shared";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db, newId, withTenant } from "../src/client";
import {
  drainPayDirty,
  loadPayContext,
  lockPeriod,
  PayPeriodProblem,
  previewPeriod,
  runPayTick,
  tenantsWithPayWork,
} from "../src/jobs/pay";
import { hasDocker, startTestDb, type TestDb } from "./support/pg";

const NOV = { year: 2026, month: 11 };
const DEC = { year: 2026, month: 12 };
const NOW = new Date("2026-12-01T10:00:00Z");

describe.skipIf(!hasDocker)("Phase 8 pay engine", () => {
  let db: TestDb;
  let appDb: Db;
  let platformDb: Db;
  const pools: pg.Pool[] = [];
  const q = (sql: string, params: unknown[] = []) => db.admin.query(sql, params);
  const square = `ST_GeomFromText('POLYGON((-13.231 8.465, -13.230 8.465, -13.230 8.466, -13.231 8.466, -13.231 8.465))', 4326)`;

  interface Company {
    tenantId: string;
    siteId: string;
    guardId: string;
    asg: Map<number, string>;
  }

  async function company(slug: string, settings: unknown = {}): Promise<Company> {
    const c: Company = { tenantId: newId(), siteId: newId(), guardId: newId(), asg: new Map() };
    await q(
      `insert into tenants (id, name, slug, country, timezone, currency, settings)
       values ($1, $2, $3, 'SL', 'Africa/Freetown', 'SLE', $4)`,
      [c.tenantId, slug, `${slug}-${c.tenantId.slice(-6)}`, TenantSettings.parse(settings)],
    );
    await q(
      `insert into sites (id, tenant_id, name, timezone, geofence, center)
       values ($1, $2, 'Aberdeen Bank', 'Africa/Freetown', ${square}, ST_SetSRID(ST_MakePoint(-13.2305, 8.4655), 4326))`,
      [c.siteId, c.tenantId],
    );
    await q(
      `insert into users (id, tenant_id, role, full_name, badge_number, home_site_id, payout_method, payout_provider, payout_account)
       values ($1, $2, 'GUARD', 'Fatmata Kamara', 'G-001', $3, 'mobile_money', 'Orange Money', '076000111')`,
      [c.guardId, c.tenantId, c.siteId],
    );
    await q(
      `insert into staff_compensation (id, tenant_id, user_id, effective_from, amount_minor, currency, allowances)
       values ($1, $2, $3, '2026-10-01', 300000, 'SLE', '[]')`,
      [newId(), c.tenantId, c.guardId],
    );
    return c;
  }

  /** A 12-hour day shift on `day` of November (Freetown = UTC). */
  async function shift(c: Company, day: number, status: string, late = 0) {
    const start = new Date(Date.UTC(2026, 10, day, 7));
    const end = new Date(Date.UTC(2026, 10, day, 19));
    const [shiftId, id] = [newId(), newId()];
    await q(
      `insert into shifts (id, tenant_id, site_id, start_at, end_at) values ($1, $2, $3, $4, $5)`,
      [shiftId, c.tenantId, c.siteId, start, end],
    );
    await q(
      `insert into shift_assignments (id, tenant_id, shift_id, guard_id, start_at, end_at, status, late_minutes)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [id, c.tenantId, shiftId, c.guardId, start, end, status, late || null],
    );
    c.asg.set(day, id);
    return id;
  }

  const drain = (c: Company, now = NOW) =>
    withTenant(appDb, c.tenantId, (tx) => drainPayDirty(tx, c.tenantId, now));
  const running = async (c: Company, p = NOV) =>
    (
      await q(
        `select * from pay_running_totals where tenant_id = $1 and user_id = $2 and year = $3 and month = $4`,
        [c.tenantId, c.guardId, p.year, p.month],
      )
    ).rows[0];
  const dirty = async (c: Company) =>
    (
      await q(`select year, month from pay_dirty where tenant_id = $1 order by year, month`, [
        c.tenantId,
      ])
    ).rows.map((r) => `${r.year}-${r.month}`);
  const setStatus = (c: Company, day: number, status: string) =>
    q(`update shift_assignments set status = $2 where id = $1`, [c.asg.get(day), status]);

  let a: Company;
  let b: Company;

  beforeAll(async () => {
    db = await startTestDb();
    const x = createDb({ connectionString: db.appUrl, max: 4 });
    const p = createDb({ connectionString: db.platformUrl, max: 2 });
    appDb = x.db;
    platformDb = p.db;
    pools.push(x.pool, p.pool);

    a = await company("pay-a");
    b = await company("pay-b");
    for (let d = 1; d <= 10; d++) await shift(a, d, "completed");
    await shift(a, 11, "no_show");
    await shift(a, 12, "completed", 20); // 15 min beyond the 5-min grace
    await shift(a, 13, "on_leave");
    await q(
      `insert into leave_entries (id, tenant_id, user_id, start_date, end_date, kind, paid)
       values ($1, $2, $3, '2026-11-13', '2026-11-13', 'unpaid', false)`,
      [newId(), a.tenantId, a.guardId],
    );
    await shift(a, 20, "scheduled"); // never resolved: not final
    await shift(b, 1, "completed");
  }, 120_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    await db?.stop();
  });

  it("marks the guard's month when shifts, salary or leave change", async () => {
    expect(await dirty(a)).toContain("2026-11");
    expect(await tenantsWithPayWork(platformDb)).toEqual(
      expect.arrayContaining([a.tenantId, b.tenantId]),
    );
  });

  it("drains the outbox into the running totals with exact money", async () => {
    const r = await drain(a);
    expect(r.updated).toBeGreaterThanOrEqual(1);
    const t = await running(a);
    // 300000 salary − 10000 absent − 208 late (15 × 10000 / 720) − 10000 unpaid leave.
    expect(t.net_minor).toBe("279792");
    expect(t.base_minor).toBe("300000");
    expect(t.taken_off_minor).toBe("20208");
    expect(t.days_worked).toBe(11);
    expect(t.absent_days).toBe(1);
    expect(t.leave_days).toBe(1);
    expect(t.late_minutes).toBe(20);
    expect(t.pending_shifts).toBe(1);
    expect(t.estimate).toBe(true);
    expect(t.daily_wage_minor).toBe("10000");
    expect(t.lines.map((l: { code: string }) => l.code)).toEqual(
      expect.arrayContaining(["SALARY", "ABSENT", "LATE", "LEAVE_UNPAID"]),
    );
    expect(await dirty(a)).toEqual([]);
  });

  it("the running total equals the full recompute", async () => {
    const p = await withTenant(appDb, a.tenantId, async (tx) =>
      previewPeriod(tx, await loadPayContext(tx, a.tenantId), NOV, NOW),
    );
    expect(p.reconciliation.mismatched).toEqual([]);
    expect(p.reconciliation.missing).toEqual([]);
    expect(p.reconciliation.matched).toBe(1);
    expect(p.totals.netMinor).toBe("279792");
    expect(p.closable).toBe(true);
  });

  it("a status change and a waiver are picked up", async () => {
    await setStatus(a, 1, "no_show");
    expect(await dirty(a)).toEqual(["2026-11"]);
    await drain(a);
    expect((await running(a)).net_minor).toBe("269792");

    await q(
      `insert into pay_waivers (id, tenant_id, assignment_id, user_id, rule, reason)
       values ($1, $2, $3, $4, 'absent', 'Hospital note')`,
      [newId(), a.tenantId, a.asg.get(11), a.guardId],
    );
    await drain(a);
    const t = await running(a);
    expect(t.net_minor).toBe("279792");
    const waived = t.lines.find(
      (l: { code: string; waived: unknown }) => l.code === "ABSENT" && l.waived,
    );
    expect(waived.waived).toEqual({ reason: "Hospital note", originalMinor: "-10000" });
    await setStatus(a, 1, "completed");
    await drain(a);
    expect((await running(a)).net_minor).toBe("289792");
  });

  it("a public holiday marks everyone booked that month", async () => {
    await q(
      `insert into public_holidays (id, tenant_id, date, name) values ($1, $2, '2026-11-05', 'Test day')`,
      [newId(), a.tenantId],
    );
    expect(await dirty(a)).toContain("2026-11");
    await drain(a);
    // Holiday multiplier is 1.0× by default: no premium, the same total.
    expect((await running(a)).net_minor).toBe("289792");
  });

  it("closes the month: payslips, lines, lock; never twice", async () => {
    const r = await withTenant(appDb, a.tenantId, async (tx) =>
      lockPeriod(tx, await loadPayContext(tx, a.tenantId), NOV, null, NOW),
    );
    expect(r.payslips).toBe(1);
    expect(r.reconciliation.mismatched).toEqual([]);
    expect(r.totals.netMinor).toBe("289792");
    const slip = (await q(`select * from payslips where tenant_id = $1`, [a.tenantId])).rows[0];
    expect(slip.net_minor).toBe("289792");
    expect(slip.staff).toMatchObject({
      fullName: "Fatmata Kamara",
      badgeNumber: "G-001",
      payoutProvider: "Orange Money",
    });
    expect(slip.rules.dailyRateMethod).toBe("FIXED_DAYS");
    const lines = (
      await q(`select code, amount_minor from payroll_lines where payslip_id = $1`, [slip.id])
    ).rows;
    const sum = lines.reduce(
      (s: bigint, l: { amount_minor: string }) => s + BigInt(l.amount_minor),
      0n,
    );
    expect(sum).toBe(289792n);
    const period = (
      await q(`select status, locked_at from pay_periods where tenant_id = $1`, [a.tenantId])
    ).rows[0];
    expect(period.status).toBe("locked");

    await expect(
      withTenant(appDb, a.tenantId, async (tx) =>
        lockPeriod(tx, await loadPayContext(tx, a.tenantId), NOV, null, NOW),
      ),
    ).rejects.toBeInstanceOf(PayPeriodProblem);
    await expect(
      withTenant(appDb, a.tenantId, async (tx) =>
        lockPeriod(tx, await loadPayContext(tx, a.tenantId), DEC, null, NOW),
      ),
    ).rejects.toThrow(/can be closed from 2026-12-28/);
    await expect(q(`update payslips set net_minor = 1 where id = $1`, [slip.id])).rejects.toThrow();
    await expect(q(`delete from payroll_lines where payslip_id = $1`, [slip.id])).rejects.toThrow();
  });

  it("a change to a closed month becomes one correction next month, and goes away if undone", async () => {
    await setStatus(a, 2, "no_show");
    await drain(a);
    const corr = async () =>
      (
        await q(
          `select direction, total_minor, start_period, source_period, cancelled_at from pay_adjustments
           where tenant_id = $1 and kind = 'correction' order by created_at`,
          [a.tenantId],
        )
      ).rows;
    let c = await corr();
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({
      direction: "deduct",
      total_minor: "10000",
      start_period: "2026-12",
      source_period: "2026-11",
      cancelled_at: null,
    });
    // The closed month's payslip is unchanged.
    expect(
      (await q(`select net_minor from payslips where tenant_id = $1`, [a.tenantId])).rows[0]
        .net_minor,
    ).toBe("289792");
    // December now carries the correction.
    await drain(a);
    const dec = await running(a, DEC);
    expect(
      dec.lines.some(
        (l: { code: string; amountMinor: string }) =>
          l.code === "ADJUSTMENT_DEDUCT" && l.amountMinor === "-10000",
      ),
    ).toBe(true);

    // A second change updates the same correction.
    await setStatus(a, 3, "no_show");
    await drain(a);
    c = await corr();
    expect(c.filter((x) => !x.cancelled_at)).toHaveLength(1);
    expect(c[0].total_minor).toBe("20000");

    // Undo both: the correction is cancelled.
    await setStatus(a, 2, "completed");
    await setStatus(a, 3, "completed");
    await drain(a);
    c = await corr();
    expect(c.every((x) => x.cancelled_at)).toBe(true);
  });

  it("the worker tick drains every company, and leaves others' totals alone", async () => {
    const before = await running(a);
    const t = await runPayTick(appDb, platformDb, NOW);
    expect(t.errors).toBe(0);
    expect((await running(b)).net_minor).toBe("300000");
    expect((await running(a)).updated_at).toEqual(before.updated_at);
    expect(await dirty(b)).toEqual([]);
  });
});
