/**
 * Nightly integrity seals (SPEC §18 Phase 10 "optional hash chain", DECISIONS D-116): a hand edit or a
 * deleted row in the database is found, and the chain points at the first changed day.
 */
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db, newId } from "../src/client";
import { sealDay, sealMissedDays, verifySeals } from "../src/jobs/integrity";
import { hasDocker, startTestDb, type TestDb } from "./support/pg";

describe.skipIf(!hasDocker)("integrity seals", () => {
  let db: TestDb;
  let platformDb: Db;
  let pool: pg.Pool;
  const q = (s: string, p: unknown[] = []) => db.admin.query(s, p);
  const A = newId();
  const B = newId();
  const guard = newId();
  const device = newId();
  const days = ["2026-11-01", "2026-11-02", "2026-11-03"];

  async function tenant(id: string, slug: string) {
    await q(
      `insert into tenants (id, name, slug, country, timezone, currency) values ($1, $2, $3, 'SL', 'Africa/Freetown', 'SLE')`,
      [id, `Company ${slug}`, slug],
    );
  }
  async function audit(tenantId: string, day: string, action: string) {
    await q(
      `insert into audit_logs (id, tenant_id, actor_type, action, data, created_at)
       values ($1, $2, 'system', $3, '{"n": 1, "a": "x"}', $4::timestamptz)`,
      [newId(), tenantId, action, `${day}T10:00:00Z`],
    );
  }

  beforeAll(async () => {
    db = await startTestDb();
    const p = createDb({ connectionString: db.platformUrl, max: 2 });
    platformDb = p.db;
    pool = p.pool;
    await tenant(A, "alpha");
    await tenant(B, "bravo");
    await q(`insert into users (id, tenant_id, role, full_name) values ($1, $2, 'GUARD', 'Guard')`, [
      guard,
      A,
    ]);
    await q(
      `insert into devices (id, tenant_id, user_id, platform) values ($1, $2, $3, 'android')`,
      [device, A, guard],
    );
    for (const day of days) {
      await audit(A, day, "site.updated");
      await audit(A, day, "staff.created");
      await audit(B, day, "site.updated");
      await q(
        `insert into attendance_events (id, tenant_id, guard_id, device_id, type, trusted_time, time_source,
           server_received_at, signature_valid, verification_score, decision, payload, signature)
         values ($1, $2, $3, $4, 'CLOCK_IN', $5::timestamptz, 'server', $5::timestamptz, true, 100,
           'accepted', '{"v":1}', 'sig')`,
        [newId(), A, guard, device, `${day}T07:00:00Z`],
      );
    }
  }, 300_000);

  afterAll(async () => {
    await pool?.end();
    await db?.stop();
  });

  it("seals each finished day once, chained to the day before", async () => {
    const runs = await sealMissedDays(platformDb, new Date("2026-11-04T01:30:00Z"), {
      firstDay: days[0],
    });
    expect(runs.map((r) => [r.day, r.sealed])).toEqual([
      ["2026-11-01", 3], // A attendance + A audit + B audit
      ["2026-11-02", 3],
      ["2026-11-03", 3],
    ]);
    expect((await sealDay(platformDb, "2026-11-02")).skipped).toBe(3); // running twice is harmless
    const seals = await q(
      `select kind, day::text, row_count, digest, prev_digest from integrity_seals
        where tenant_id = $1 order by kind, day`,
      [A],
    );
    expect(seals.rows.map((s) => [s.kind, s.day, s.row_count])).toEqual([
      ["attendance", "2026-11-01", 1],
      ["attendance", "2026-11-02", 1],
      ["attendance", "2026-11-03", 1],
      ["audit", "2026-11-01", 2],
      ["audit", "2026-11-02", 2],
      ["audit", "2026-11-03", 2],
    ]);
    expect(seals.rows[0].prev_digest).toBeNull();
    expect(seals.rows[1].prev_digest).toBe(seals.rows[0].digest);
    expect(await verifySeals(platformDb, A)).toEqual({ checked: 6, problems: [] });
  });

  it("finds a hand edit and a deleted row made with direct database access", async () => {
    // The app role cannot do this (append-only); a superuser can, after switching the trigger off.
    await q(`alter table attendance_events disable trigger forbid_mutation`);
    await q(
      `update attendance_events set decision = 'rejected' where tenant_id = $1 and server_received_at::date = '2026-11-02'`,
      [A],
    );
    await q(`alter table attendance_events enable trigger forbid_mutation`);
    await q(`alter table audit_logs disable trigger forbid_mutation`);
    await q(
      `delete from audit_logs where tenant_id = $1 and action = 'staff.created' and created_at::date = '2026-11-03'`,
      [A],
    );
    await q(`alter table audit_logs enable trigger forbid_mutation`);

    const r = await verifySeals(platformDb, A);
    expect(r.problems).toEqual([
      { kind: "attendance", day: "2026-11-02", problem: "changed", sealedRows: 1, rowsNow: 1 },
      { kind: "audit", day: "2026-11-03", problem: "changed", sealedRows: 2, rowsNow: 1 },
    ]);
    // The other company is untouched.
    expect((await verifySeals(platformDb, B)).problems).toEqual([]);
  });

  it("finds a replaced seal (the chain no longer links)", async () => {
    await q(`alter table integrity_seals disable trigger forbid_mutation`);
    await q(
      `update integrity_seals set digest = repeat('b', 64)
        where tenant_id = $1 and kind = 'audit' and day = '2026-11-01'`,
      [B],
    );
    await q(`alter table integrity_seals enable trigger forbid_mutation`);
    const r = await verifySeals(platformDb, B);
    expect(r.problems.map((p) => [p.day, p.problem])).toEqual([
      ["2026-11-01", "changed"],
      ["2026-11-02", "chain_broken"],
    ]);
  });

  it("companies can read their own seals but not write them", async () => {
    const app = createDb({ connectionString: db.appUrl, max: 1 });
    const c = await app.pool.connect();
    try {
      await c.query("begin");
      await c.query("select set_config('app.tenant_id', $1, true)", [A]);
      const r = await c.query("select count(*)::int n from integrity_seals");
      expect(r.rows[0].n).toBe(6);
      await expect(
        c.query(
          `insert into integrity_seals (id, tenant_id, kind, day, row_count, digest)
           values ($1, $2, 'audit', '2026-12-01', 1, repeat('c', 64))`,
          [newId(), A],
        ),
      ).rejects.toThrow(/permission denied/);
      await c.query("rollback");
    } finally {
      c.release();
      await app.pool.end();
    }
  });
});
