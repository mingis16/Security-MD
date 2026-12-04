/**
 * Phase 2 database rules that protect data even if application code has a bug:
 * - one guard can never be booked on overlapping shifts (back-to-back is fine: a second shift);
 * - salary history is append-only;
 * - a site boundary must be a valid shape;
 * - generating a shift pattern twice can't create duplicate shifts.
 */
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newId } from "../src/client";
import { asTenant, hasDocker, startTestDb, type TestDb } from "./support/pg";

describe.skipIf(!hasDocker)("Phase 2 database rules", () => {
  let db: TestDb;
  let app: pg.Client;
  const tenantId = newId();
  const guardId = newId();
  const siteId = newId();
  const templateId = newId();

  const square = `ST_GeomFromText('POLYGON((-13.231 8.465, -13.230 8.465, -13.230 8.466, -13.231 8.466, -13.231 8.465))', 4326)`;

  beforeAll(async () => {
    db = await startTestDb();
    app = new pg.Client({ connectionString: db.appUrl });
    await app.connect();
    await db.admin.query(
      `insert into tenants (id, name, slug, country, timezone, currency) values ($1, 'Alpha', $2, 'SL', 'Africa/Freetown', 'SLE')`,
      [tenantId, `alpha-${tenantId.slice(-6)}`],
    );
    await db.admin.query(
      `insert into users (id, tenant_id, role, full_name, badge_number) values ($1, $2, 'GUARD', 'Guard One', 'G-1')`,
      [guardId, tenantId],
    );
    await db.admin.query(
      `insert into sites (id, tenant_id, name, timezone, geofence, center)
       values ($1, $2, 'Main Gate', 'Africa/Freetown', ${square}, ST_SetSRID(ST_MakePoint(-13.2305, 8.4655), 4326))`,
      [siteId, tenantId],
    );
    await db.admin.query(
      `insert into roster_templates (id, tenant_id, site_id, name, start_time, duration_minutes, rule, active_from)
       values ($1, $2, $3, 'Day', '06:00', 720, '{"kind":"daily"}', '2026-12-01')`,
      [templateId, tenantId, siteId],
    );
  }, 600_000);

  afterAll(async () => {
    await app?.end();
    await db?.stop();
  });

  /** Inserts a shift + an assignment for the guard, as the app role inside the tenant. */
  async function book(startIso: string, hours: number, status = "scheduled") {
    const shiftId = newId();
    await app.query(
      `insert into shifts (id, tenant_id, site_id, start_at, end_at)
       values ($1, $2, $3, $4::timestamptz, $4::timestamptz + make_interval(hours => $5))`,
      [shiftId, tenantId, siteId, startIso, hours],
    );
    await app.query(
      `insert into shift_assignments (id, tenant_id, shift_id, guard_id, start_at, end_at, status)
       select $1, $2, id, $3, start_at, end_at, $4 from shifts where id = $5`,
      [newId(), tenantId, guardId, status, shiftId],
    );
  }

  it("refuses overlapping shifts for one guard", async () => {
    await expect(
      asTenant(app, tenantId, async () => {
        await book("2026-12-10T06:00:00Z", 12);
        await book("2026-12-10T12:00:00Z", 12);
      }),
    ).rejects.toThrow(/shift_assignments_no_overlap/);
  });

  it("allows back-to-back shifts (a second shift) and ignores cancelled ones", async () => {
    await asTenant(app, tenantId, async () => {
      await book("2026-12-11T06:00:00Z", 12);
      await book("2026-12-11T18:00:00Z", 12);
      await book("2026-12-11T10:00:00Z", 4, "cancelled");
    });
  });

  it("salary history can't be changed or deleted", async () => {
    await asTenant(app, tenantId, async () => {
      const id = newId();
      await app.query(
        `insert into staff_compensation (id, tenant_id, user_id, effective_from, amount_minor, currency)
         values ($1, $2, $3, '2026-12-01', 300000, 'SLE')`,
        [id, tenantId, guardId],
      );
      await expect(app.query("update staff_compensation set amount_minor = 1")).rejects.toThrow(
        /permission denied|append-only/,
      );
    });
    await expect(
      asTenant(app, tenantId, () => app.query("delete from staff_compensation")),
    ).rejects.toThrow(/permission denied|append-only/);
  });

  it("refuses a boundary whose lines cross", async () => {
    await expect(
      asTenant(app, tenantId, () =>
        app.query(
          `insert into sites (id, tenant_id, name, timezone, geofence, center)
           values ($1, $2, 'Bow tie', 'Africa/Freetown',
             ST_GeomFromText('POLYGON((0 0, 1 1, 1 0, 0 1, 0 0))', 4326), ST_SetSRID(ST_MakePoint(0, 0), 4326))`,
          [newId(), tenantId],
        ),
      ),
    ).rejects.toThrow(/sites_geofence_check/);
  });

  it("a pattern can't create the same shift twice", async () => {
    await expect(
      asTenant(app, tenantId, async () => {
        for (let i = 0; i < 2; i++) {
          await app.query(
            `insert into shifts (id, tenant_id, site_id, template_id, start_at, end_at)
             values ($1, $2, $3, $4, '2026-12-12T06:00:00Z', '2026-12-12T18:00:00Z')`,
            [newId(), tenantId, siteId, templateId],
          );
        }
      }),
    ).rejects.toThrow(/shifts_template_start_key/);
  });

  it("finds a point inside the boundary with PostGIS", async () => {
    const r = await asTenant(app, tenantId, () =>
      app.query<{ inside: boolean; far: boolean }>(
        `select ST_Contains(geofence, ST_SetSRID(ST_MakePoint(-13.2305, 8.4655), 4326)) as inside,
                ST_DWithin(geofence::geography, ST_SetSRID(ST_MakePoint(-13.2400, 8.4655), 4326)::geography, 100) as far
         from sites where id = $1`,
        [siteId],
      ),
    );
    expect(r.rows[0]).toEqual({ inside: true, far: false });
  });
});
