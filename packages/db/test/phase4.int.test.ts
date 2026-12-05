/**
 * Phase 4 database rules that protect evidence even if application code has a bug (spec §9.8):
 * - reviews and corrections are append-only, also for their own tenant;
 * - rejecting needs a reason; a correction always needs a reason, and a time only when setting one;
 * - the original attendance event can never be edited.
 */
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newId } from "../src/client";
import { asTenant, hasDocker, startTestDb, type TestDb } from "./support/pg";

describe.skipIf(!hasDocker)("Phase 4 database rules", () => {
  let db: TestDb;
  let app: pg.Client;
  const tenantId = newId();
  const guardId = newId();
  const managerId = newId();
  const deviceId = newId();
  const siteId = newId();
  const shiftId = newId();
  const assignmentId = newId();
  const eventId = newId();

  const square = `ST_GeomFromText('POLYGON((-13.231 8.465, -13.230 8.465, -13.230 8.466, -13.231 8.466, -13.231 8.465))', 4326)`;

  beforeAll(async () => {
    db = await startTestDb();
    app = new pg.Client({ connectionString: db.appUrl });
    await app.connect();
    const q = (sql: string, params: unknown[]) => db.admin.query(sql, params);
    await q(
      `insert into tenants (id, name, slug, country, timezone, currency) values ($1, 'Alpha', $2, 'SL', 'Africa/Freetown', 'SLE')`,
      [tenantId, `alpha-${tenantId.slice(-6)}`],
    );
    await q(
      `insert into users (id, tenant_id, role, full_name) values ($1, $3, 'GUARD', 'Guard'), ($2, $3, 'OPS_MANAGER', 'Manager')`,
      [guardId, managerId, tenantId],
    );
    await q(
      `insert into devices (id, tenant_id, user_id, platform) values ($1, $2, $3, 'android')`,
      [deviceId, tenantId, guardId],
    );
    await q(
      `insert into sites (id, tenant_id, name, timezone, geofence, center)
       values ($1, $2, 'Gate', 'Africa/Freetown', ${square}, ST_SetSRID(ST_MakePoint(-13.2305, 8.4655), 4326))`,
      [siteId, tenantId],
    );
    await q(
      `insert into shifts (id, tenant_id, site_id, start_at, end_at) values ($1, $2, $3, '2026-12-10T06:00Z', '2026-12-10T18:00Z')`,
      [shiftId, tenantId, siteId],
    );
    await q(
      `insert into shift_assignments (id, tenant_id, shift_id, guard_id, start_at, end_at)
       values ($1, $2, $3, $4, '2026-12-10T06:00Z', '2026-12-10T18:00Z')`,
      [assignmentId, tenantId, shiftId, guardId],
    );
    await q(
      `insert into attendance_events (id, tenant_id, guard_id, device_id, assignment_id, type, trusted_time, time_source,
         signature_valid, verification_score, verification_reasons, decision, payload, signature, sampled)
       values ($1, $2, $3, $4, $5, 'CLOCK_IN', '2026-12-10T06:20Z', 'server', true, 60, '["OUTSIDE_BOUNDARY"]', 'flagged', '{}', 'sig', false)`,
      [eventId, tenantId, guardId, deviceId, assignmentId],
    );
    // Committed rows to try to change (asTenant() below always rolls back).
    await q(
      `insert into attendance_reviews (id, tenant_id, event_id, reviewer_id, outcome) values ($1, $2, $3, $4, 'approved')`,
      [newId(), tenantId, eventId, managerId],
    );
    await q(
      `insert into attendance_overrides (id, tenant_id, assignment_id, guard_id, kind, corrected_time, reason, created_by)
       values ($1, $2, $3, $4, 'set_in', '2026-12-10T06:00Z', 'Seed correction', $5)`,
      [newId(), tenantId, assignmentId, guardId, managerId],
    );
  }, 600_000);

  afterAll(async () => {
    await app?.end();
    await db?.stop();
  });

  const review = (outcome: string, note: string | null) =>
    asTenant(app, tenantId, () =>
      app.query(
        `insert into attendance_reviews (id, tenant_id, event_id, reviewer_id, outcome, note) values ($1, $2, $3, $4, $5, $6)`,
        [newId(), tenantId, eventId, managerId, outcome, note],
      ),
    );
  const correct = (kind: string, time: string | null, reason: string) =>
    asTenant(app, tenantId, () =>
      app.query(
        `insert into attendance_overrides (id, tenant_id, assignment_id, guard_id, kind, corrected_time, reason, created_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [newId(), tenantId, assignmentId, guardId, kind, time, reason, managerId],
      ),
    );

  it("approving needs no reason; rejecting does", async () => {
    await expect(review("approved", null)).resolves.toBeTruthy();
    await expect(review("rejected", null)).rejects.toThrow(/check/i);
    await expect(review("rejected", "  ")).rejects.toThrow(/check/i);
    await expect(review("rejected", "Not the same person")).resolves.toBeTruthy();
  });

  it("a correction needs a reason, and a time exactly when it sets one", async () => {
    await expect(correct("set_in", "2026-12-10T06:00Z", "Phone was broken")).resolves.toBeTruthy();
    await expect(correct("set_in", "2026-12-10T06:00Z", "")).rejects.toThrow(/check/i);
    await expect(correct("set_out", null, "Forgot to clock out")).rejects.toThrow(/check/i);
    await expect(correct("clear_out", "2026-12-10T18:00Z", "Pressed by mistake")).rejects.toThrow(
      /check/i,
    );
    await expect(correct("clear_out", null, "Pressed by mistake")).resolves.toBeTruthy();
  });

  for (const table of ["attendance_reviews", "attendance_overrides", "attendance_events"]) {
    it(`${table} can't be changed or deleted, even by its own company or the platform role`, async () => {
      await expect(
        asTenant(app, tenantId, () => app.query(`update ${table} set tenant_id = tenant_id`)),
      ).rejects.toThrow(/permission denied|append-only/);
      await expect(
        asTenant(app, tenantId, () => app.query(`delete from ${table}`)),
      ).rejects.toThrow(/permission denied|append-only/);
      // The platform role can't even see tenant rows without a tenant set (RLS), so its DELETE
      // either fails or finds nothing — in both cases every row must still be there.
      const before = await db.admin.query(`select count(*)::int as n from ${table}`);
      const platform = new pg.Client({ connectionString: db.platformUrl });
      await platform.connect();
      try {
        await platform.query(`delete from ${table}`).then(
          (r) => expect(r.rowCount).toBe(0),
          (e: Error) => expect(e.message).toMatch(/permission denied|append-only/),
        );
      } finally {
        await platform.end();
      }
      const after = await db.admin.query(`select count(*)::int as n from ${table}`);
      expect(after.rows[0].n).toBe(before.rows[0].n);
      expect(before.rows[0].n).toBeGreaterThan(0);
    });
  }

  it("not even the database owner can edit a review or correction (trigger)", async () => {
    await expect(db.admin.query("update attendance_reviews set note = 'x'")).rejects.toThrow(
      /append-only/,
    );
    await expect(db.admin.query("delete from attendance_overrides")).rejects.toThrow(/append-only/);
  });

  it("a review must point at an event of the same company", async () => {
    const other = newId();
    await db.admin.query(
      `insert into tenants (id, name, slug, country, timezone, currency) values ($1, 'Beta', $2, 'SL', 'Africa/Freetown', 'SLE')`,
      [other, `beta-${other.slice(-6)}`],
    );
    await db.admin.query(
      `insert into users (id, tenant_id, role, full_name) values ($1, $2, 'GUARD', 'Beta Guard')`,
      [newId(), other],
    );
    await expect(
      asTenant(app, other, () =>
        app.query(
          `insert into attendance_reviews (id, tenant_id, event_id, reviewer_id, outcome) values ($1, $2, $3, $4, 'approved')`,
          [newId(), other, eventId, managerId],
        ),
      ),
    ).rejects.toThrow(/foreign key|violates/);
  });
});
