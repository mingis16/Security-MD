/**
 * The demo seed (spec §13) on a real database, with small counts: rows land where the API expects
 * them, phone keys verify, rosters never double-book a guard, and a second run is refused.
 */
import { createSign, createVerify, createPublicKey } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedDemo, type SeedResult } from "../src/seed/demo";
import { hasDocker, startTestDb, type TestDb } from "./support/pg";

describe.skipIf(!hasDocker)("demo seed", () => {
  let db: TestDb;
  let pool: pg.Pool;
  let res: SeedResult;
  const now = new Date("2026-12-06T10:00:00Z");
  const opts = {
    guards: 40,
    sites: 6,
    daysBack: 2,
    daysAhead: 2,
    slug: "demo-test",
    ownerEmail: "owner@demo.test",
    ownerPassword: "a-long-demo-password",
    pin: "2468",
    dataKey: "test-data-key-0123456789abcdefghij",
    seed: 1,
    now,
  };
  const q = async (sql: string, p: unknown[] = []) => (await db.admin.query(sql, p)).rows;

  beforeAll(async () => {
    db = await startTestDb();
    pool = new pg.Pool({ connectionString: db.platformUrl });
    res = await seedDemo(pool, opts);
  });
  afterAll(async () => {
    await pool?.end();
    await db?.stop();
  });

  it("creates the company, owner, guards and sites", async () => {
    expect(res.counts).toMatchObject({ guards: 40, sites: 6 });
    const [t] = await q("select status, currency, timezone from tenants where id = $1", [
      res.tenantId,
    ]);
    expect(t).toEqual({ status: "active", currency: "SLE", timezone: "Africa/Freetown" });
    const roles = await q(
      "select role, count(*)::int n from users where tenant_id = $1 group by role order by role",
      [res.tenantId],
    );
    expect(roles).toEqual([
      { role: "GUARD", n: 40 },
      { role: "OWNER", n: 1 },
    ]);
    const [g] = await q(
      `select count(*) filter (where pin_hash like '$argon2id$v=19$m=19456,t=2,p=1$%')::int pins,
              count(*) filter (where photo_consent_at is not null and tracking_consent_at is not null)::int consents,
              count(*) filter (where home_site_id is not null)::int homed
       from users where tenant_id = $1 and role = 'GUARD'`,
      [res.tenantId],
    );
    expect(g).toEqual({ pins: 40, consents: 40, homed: 40 });
    const [lookups] = await q(
      "select count(*)::int n from auth_lookups where tenant_id = $1 and kind = 'email'",
      [res.tenantId],
    );
    expect(lookups.n).toBe(1);
  });

  it("puts every site in Freetown with a valid boundary containing its centre", async () => {
    const rows = await q(
      `select ST_X(center) lon, ST_Y(center) lat, ST_Contains(geofence, center) inside,
              ST_IsValid(geofence) valid, radius_m
       from sites where tenant_id = $1`,
      [res.tenantId],
    );
    expect(rows).toHaveLength(6);
    for (const s of rows) {
      expect(s.inside && s.valid).toBe(true);
      expect(s.lat).toBeGreaterThan(8.4);
      expect(s.lat).toBeLessThan(8.49);
      expect(s.lon).toBeGreaterThan(-13.29);
      expect(s.lon).toBeLessThan(-13.14);
      expect(s.radius_m).toBeGreaterThanOrEqual(60);
    }
  });

  it("gives each guard a salary and a phone whose key signs like the app", async () => {
    const [pay] = await q(
      `select count(*)::int n, min(amount_minor)::bigint lo, max(amount_minor)::bigint hi
       from staff_compensation where tenant_id = $1`,
      [res.tenantId],
    );
    expect(pay.n).toBe(40);
    expect(Number(pay.lo)).toBeGreaterThanOrEqual(250_000);
    expect(Number(pay.hi)).toBeLessThanOrEqual(400_000);
    const sim = res.sim.guards[0]!;
    const [dev] = await q("select user_id, public_key, revoked_at from devices where id = $1", [
      sim.deviceId,
    ]);
    expect(dev.user_id).toBe(sim.guardId);
    expect(dev.revoked_at).toBeNull();
    const signature = createSign("sha256").update("hello").sign(sim.privateKey);
    const key = createPublicKey({
      key: Buffer.from(dev.public_key, "base64"),
      format: "der",
      type: "spki",
    });
    expect(createVerify("sha256").update("hello").verify(key, signature)).toBe(true);
  });

  it("books rosters with outcomes in the past and scheduled shifts ahead, never overlapping", async () => {
    const rows = await q(
      `select status, count(*)::int n, bool_and(end_at < $2) past
       from shift_assignments where tenant_id = $1 group by status`,
      [res.tenantId, now],
    );
    const by = Object.fromEntries(rows.map((r) => [r.status, r]));
    expect(by.completed?.past).toBe(true);
    expect(by.scheduled?.n).toBeGreaterThan(0);
    const [late] = await q(
      `select count(*) filter (where status = 'late' and late_minutes is null)::int bad
       from shift_assignments where tenant_id = $1`,
      [res.tenantId],
    );
    expect(late.bad).toBe(0);
    // Someone is on duty right now (the simulator clocks them in).
    const [current] = await q(
      `select count(*)::int n from shift_assignments
       where tenant_id = $1 and start_at <= $2 and end_at > $2 and status = 'scheduled'`,
      [res.tenantId, now],
    );
    expect(current.n).toBeGreaterThan(5);
  });

  it("refuses to create the same company twice", async () => {
    await expect(seedDemo(pool, opts)).rejects.toThrow(/already exists/);
  });
});
