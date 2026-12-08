/**
 * The daily client report (Phase 8): one email per client contact per day, only after the report
 * hour (company time), never twice; names hidden when the company switches them off.
 */
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db, withTenant } from "../src/client";
import {
  buildDailyReport,
  dayBefore,
  type DailyReportMail,
  runDailyReports,
} from "../src/jobs/client-report";
import { seedDemo, type SeedResult } from "../src/seed/demo";
import { hasDocker, startTestDb, type TestDb } from "./support/pg";

describe.skipIf(!hasDocker)("daily client report", () => {
  let db: TestDb;
  let pool: pg.Pool;
  let appDb: Db;
  let platformDb: Db;
  const pools: pg.Pool[] = [];
  let res: SeedResult;
  const seededAt = new Date("2026-12-06T10:00:00Z");
  const q = async (sql: string, p: unknown[] = []) => (await db.admin.query(sql, p)).rows;

  beforeAll(async () => {
    db = await startTestDb();
    pool = new pg.Pool({ connectionString: db.platformUrl });
    const a = createDb({ connectionString: db.appUrl, max: 2 });
    const p = createDb({ connectionString: db.platformUrl, max: 2 });
    appDb = a.db;
    platformDb = p.db;
    pools.push(a.pool, p.pool, pool);
    res = await seedDemo(pool, {
      guards: 12,
      sites: 3,
      daysBack: 2,
      daysAhead: 1,
      slug: "demo-report",
      ownerEmail: "owner@demo-report.test",
      ownerPassword: "a-long-demo-password",
      pin: "2468",
      dataKey: "test-data-key-0123456789abcdefghij",
      seed: 5,
      now: seededAt,
      clientEmail: "client@demo-report.test",
    });
  }, 300_000);
  afterAll(async () => {
    await Promise.all(pools.map((x) => x.end()));
    await db?.stop();
  });

  it("builds yesterday's report for the client's sites only", async () => {
    const [cv] = await q(
      `select client_id from users where tenant_id = $1 and role = 'CLIENT_VIEWER'`,
      [res.tenantId],
    );
    const r = await withTenant(appDb, res.tenantId, (tx) =>
      buildDailyReport(tx, cv.client_id, "2026-12-05", seededAt),
    );
    expect(r).not.toBeNull();
    const own = await q(`select name from sites where client_id = $1 order by name`, [
      cv.client_id,
    ]);
    expect(r!.sites.map((s) => s.name)).toEqual(own.map((s) => s.name));
    const shifts = r!.sites.flatMap((s) => s.shifts);
    expect(shifts.length).toBeGreaterThan(0);
    expect(shifts[0]!.planned).toMatch(/^\d\d:\d\d–\d\d:\d\d$/);
    expect(dayBefore("2026-03-01")).toBe("2026-02-28");
  });

  it("hides guard names when the company switches them off", async () => {
    const [cv] = await q(
      `select client_id from users where tenant_id = $1 and role = 'CLIENT_VIEWER'`,
      [res.tenantId],
    );
    await q(
      `update tenants set settings = jsonb_set(settings, '{portal}', '{"showGuardNames": false}') where id = $1`,
      [res.tenantId],
    );
    const r = await withTenant(appDb, res.tenantId, (tx) =>
      buildDailyReport(tx, cv.client_id, "2026-12-05", seededAt),
    );
    const names = r!.sites.flatMap((s) => s.shifts.map((x) => x.guard));
    expect(names.every((n) => /^Guard \d+$/.test(n))).toBe(true);
    await q(`update tenants set settings = settings - 'portal' where id = $1`, [res.tenantId]);
  });

  it("emails once per contact per day, only after 07:00 company time", async () => {
    const sent: DailyReportMail[] = [];
    const send = async (m: DailyReportMail) => {
      sent.push(m);
      return { ok: true, providerId: "test" };
    };
    // 06:30 Freetown: too early.
    let t = await runDailyReports(appDb, platformDb, new Date("2026-12-07T06:30:00Z"), send);
    expect(t.sent).toBe(0);
    t = await runDailyReports(appDb, platformDb, new Date("2026-12-07T07:05:00Z"), send);
    expect(t.sent).toBe(1);
    expect(sent[0]!.to).toBe("client@demo-report.test");
    expect(sent[0]!.subject).toContain("2026-12-06");
    expect(sent[0]!.pdf.subarray(0, 5).toString()).toBe("%PDF-");
    // Again later the same morning: nothing new.
    t = await runDailyReports(appDb, platformDb, new Date("2026-12-07T09:00:00Z"), send);
    expect(t.sent).toBe(0);
    const logs = await q(
      `select status, template, to_masked from notifications_log where tenant_id = $1 and template = 'daily_report'`,
      [res.tenantId],
    );
    expect(logs).toEqual([
      { status: "sent", template: "daily_report", to_masked: "c…@demo-report.test" },
    ]);
  });

  it("skips a contact who switched the email off (D-121)", async () => {
    await q(
      `update users set daily_report_off_at = now() where tenant_id = $1 and role = 'CLIENT_VIEWER'`,
      [res.tenantId],
    );
    let n = 0;
    const t = await runDailyReports(
      appDb,
      platformDb,
      new Date("2026-12-09T08:00:00Z"),
      async () => {
        n++;
        return { ok: true };
      },
    );
    expect(t.sent).toBe(0);
    expect(n).toBe(0);
    await q(
      `update users set daily_report_off_at = null where tenant_id = $1 and role = 'CLIENT_VIEWER'`,
      [res.tenantId],
    );
  });

  it("sends nothing when the company turned the report off", async () => {
    await q(
      `update tenants set settings = jsonb_set(settings, '{portal}', '{"dailyReport": {"enabled": false}}') where id = $1`,
      [res.tenantId],
    );
    const t = await runDailyReports(
      appDb,
      platformDb,
      new Date("2026-12-08T08:00:00Z"),
      async () => ({
        ok: true,
      }),
    );
    expect(t.sent).toBe(0);
  });
});
