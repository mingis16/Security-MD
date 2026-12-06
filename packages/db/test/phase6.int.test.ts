/**
 * Phase 6 database rules and worker jobs (spec §9.7, §15):
 * - location points are append-only, kept 90 days, in a Timescale hypertable;
 * - the worker stores accepted batches once (re-delivery is harmless) and moves each shift's live
 *   picture: inside → outside → left site (alert) → came back (alert closed);
 * - the sweep: grace ending with no new points, tracking lost / resumed, random presence checks;
 * - a batch can never touch another company's shift.
 */
import type { PingStreamEntry } from "@guardops/shared";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db, newId } from "../src/client";
import { MemoryDueIndex } from "../src/jobs/patrols";
import {
  checkPresence,
  ingestPingBatches,
  presenceMember,
  processDuePresence,
  rebuildPresenceIndex,
} from "../src/jobs/tracking";
import { asTenant, hasDocker, startTestDb, type TestDb } from "./support/pg";

const MIN = 60_000;
// The fixture site: a ~110 m square in Freetown; its centre is inside, ~600 m east is outside.
const INSIDE = { lat: 8.4655, lon: -13.2305 };
const OUTSIDE = { lat: 8.4655, lon: -13.2245 };

describe.skipIf(!hasDocker)("Phase 6 tracking tables and jobs", () => {
  let db: TestDb;
  let app: pg.Client;
  let appDb: Db;
  let platformDb: Db;
  const pools: pg.Pool[] = [];
  const A = { tenantId: newId(), guardId: newId(), siteId: newId() };
  const B = { tenantId: newId(), guardId: newId(), siteId: newId() };
  const square = `ST_GeomFromText('POLYGON((-13.231 8.465, -13.230 8.465, -13.230 8.466, -13.231 8.466, -13.231 8.465))', 4326)`;
  const start = new Date(Math.floor((Date.now() - 3 * 3600_000) / MIN) * MIN);
  const end = new Date(start.getTime() + 12 * 3600_000);
  const at = (min: number) => new Date(start.getTime() + min * MIN);

  const q = (sql: string, params: unknown[] = []) => db.admin.query(sql, params);

  async function company(t: typeof A, slug: string) {
    await q(
      `insert into tenants (id, name, slug, country, timezone, currency) values ($1, $2, $3, 'SL', 'Africa/Freetown', 'SLE')`,
      [t.tenantId, slug, `${slug}-${t.tenantId.slice(-6)}`],
    );
    await q(
      `insert into users (id, tenant_id, role, full_name) values ($1, $2, 'GUARD', 'Guard')`,
      [t.guardId, t.tenantId],
    );
    await q(
      `insert into sites (id, tenant_id, name, timezone, geofence, center)
       values ($1, $2, 'Gate', 'Africa/Freetown', ${square}, ST_SetSRID(ST_MakePoint(-13.2305, 8.4655), 4326))`,
      [t.siteId, t.tenantId],
    );
  }

  /** A shift the guard clocked in to at `start` (+ its shift_presence row, as the API makes it). */
  async function shift(t: typeof A, extra: Record<string, unknown> = {}): Promise<string> {
    const shiftId = newId();
    const assignmentId = newId();
    await q(
      `insert into shifts (id, tenant_id, site_id, start_at, end_at) values ($1, $2, $3, $4, $5)`,
      [shiftId, t.tenantId, t.siteId, start, end],
    );
    // A fresh guard per shift avoids the "no overlapping shifts" rule.
    const guardId = newId();
    await q(
      `insert into users (id, tenant_id, role, full_name) values ($1, $2, 'GUARD', 'Guard')`,
      [guardId, t.tenantId],
    );
    await q(
      `insert into shift_assignments (id, tenant_id, shift_id, guard_id, start_at, end_at, status)
       values ($1, $2, $3, $4, $5, $6, 'on_duty')`,
      [assignmentId, t.tenantId, shiftId, guardId, start, end],
    );
    await q(
      `insert into shift_presence (assignment_id, tenant_id, guard_id, site_id, start_at, end_at, clocked_in_at,
         grace_min, lost_min, buffer_m, upload_s, presence_plan, answer_min)
       values ($1, $2, $3, $4, $5, $6, $5, 5, 10, 20, 120, $7, 3)`,
      [assignmentId, t.tenantId, guardId, t.siteId, start, end, extra.plan ?? []],
    );
    return assignmentId;
  }

  const guardOf = async (assignmentId: string) =>
    (await q(`select guard_id from shift_presence where assignment_id = $1`, [assignmentId]))
      .rows[0].guard_id as string;

  async function batch(
    t: typeof A,
    assignmentId: string,
    points: { min: number; where: { lat: number; lon: number }; acc?: number; mock?: boolean }[],
    batchId = newId(),
  ): Promise<PingStreamEntry> {
    return {
      tenantId: t.tenantId,
      guardId: await guardOf(assignmentId),
      assignmentId,
      siteId: t.siteId,
      batchId,
      acceptedAt: at(Math.max(...points.map((p) => p.min))).toISOString(),
      points: points.map((p, seq) => ({
        seq,
        t: at(p.min).toISOString(),
        lat: p.where.lat,
        lon: p.where.lon,
        acc: p.acc ?? 8,
        speed: null,
        battery: 77,
        mock: p.mock ?? false,
      })),
    };
  }

  const presence = async (id: string) =>
    (await q(`select * from shift_presence where assignment_id = $1`, [id])).rows[0];
  const eventsOf = async (id: string) =>
    (
      await q(`select type from presence_events where assignment_id = $1 order by at, id`, [id])
    ).rows.map((r) => r.type);
  const alertsOf = async (id: string) =>
    (
      await q(
        `select kind, priority, resolved_at, data from alerts where assignment_id = $1 order by created_at`,
        [id],
      )
    ).rows;

  beforeAll(async () => {
    db = await startTestDb();
    app = new pg.Client({ connectionString: db.appUrl });
    await app.connect();
    const a = createDb({ connectionString: db.appUrl, max: 4 });
    const p = createDb({ connectionString: db.platformUrl, max: 2 });
    appDb = a.db;
    platformDb = p.db;
    pools.push(a.pool, p.pool);
    await company(A, "alpha");
    await company(B, "bravo");
  }, 600_000);

  afterAll(async () => {
    await app?.end();
    await Promise.all(pools.map((p) => p.end()));
    await db?.stop();
  });

  it("location_pings is a hypertable kept 90 days (not compressed: RLS), and is append-only", async () => {
    const h = await q(
      `select compression_enabled from timescaledb_information.hypertables where hypertable_name = 'location_pings'`,
    );
    expect(h.rows).toEqual([{ compression_enabled: false }]);
    const jobs = await q(
      `select config->>'drop_after' as drop_after from timescaledb_information.jobs
       where hypertable_name = 'location_pings' and proc_name = 'policy_retention'`,
    );
    expect(jobs.rows[0]?.drop_after).toMatch(/90 days/);
    const id = await shift(A);
    await ingestPingBatches(appDb, [await batch(A, id, [{ min: 1, where: INSIDE }])], at(1));
    for (const sql of [
      `update location_pings set accuracy_m = 1 where assignment_id = $1`,
      `delete from location_pings where assignment_id = $1`,
      `update presence_events set type = 'ZONE_RETURN' where assignment_id = $1`,
    ]) {
      await expect(asTenant(app, A.tenantId, () => app.query(sql, [id]))).rejects.toThrow();
    }
  });

  it("a shift's zone and its 'outside since' always agree (database check)", async () => {
    const id = await shift(A);
    await expect(
      q(`update shift_presence set zone = 'left' where assignment_id = $1`, [id]),
    ).rejects.toThrow(/check/);
  });

  it("stores points once, drops points before clock-in, keeps fake-GPS points out of the picture", async () => {
    const id = await shift(A);
    const b = await batch(A, id, [
      { min: -5, where: INSIDE }, // before clock-in: never stored (privacy, spec §16)
      { min: 2, where: INSIDE },
      { min: 3, where: OUTSIDE, mock: true },
      { min: 4, where: INSIDE },
    ]);
    const first = await ingestPingBatches(appDb, [b], at(4));
    expect(first.stored).toBe(3);
    expect(first.deltas).toHaveLength(1);
    expect(first.deltas[0]).toMatchObject({ assignmentId: id, zone: "inside" });
    expect(first.deltas[0]!.position).toMatchObject({ lat: INSIDE.lat, battery: 77 });
    const again = await ingestPingBatches(appDb, [b], at(5));
    expect(again.stored).toBe(0);
    expect(again.deltas).toEqual([]);
    const row = await presence(id);
    expect(row).toMatchObject({ zone: "inside", tracking: "ok", mock_points: 1 });
    expect(row.last_ping_at).toEqual(at(4));
    expect(await eventsOf(id)).toEqual([]);
  });

  it("left site after the grace time: red alert; coming back closes it by itself", async () => {
    const id = await shift(A);
    await ingestPingBatches(appDb, [await batch(A, id, [{ min: 10, where: INSIDE }])], at(10));
    const out1 = await ingestPingBatches(
      appDb,
      [
        await batch(A, id, [
          { min: 11, where: OUTSIDE },
          { min: 13, where: OUTSIDE },
        ]),
      ],
      at(13),
    );
    expect(out1.alerts).toEqual([]);
    expect(out1.deltas[0]!.zone).toBe("outside");
    expect(out1.watch).toEqual([{ member: presenceMember(A.tenantId, id), at: at(16) }]);
    const out2 = await ingestPingBatches(
      appDb,
      [await batch(A, id, [{ min: 17, where: OUTSIDE }])],
      at(17),
    );
    expect(out2.alerts).toMatchObject([{ kind: "left_site", priority: "high", assignmentId: id }]);
    expect((await presence(id)).left_alert_id).toBe(out2.alerts[0]!.alertId);
    const back = await ingestPingBatches(
      appDb,
      [await batch(A, id, [{ min: 25, where: INSIDE }])],
      at(25),
    );
    expect(back.resolved).toEqual([
      {
        tenantId: A.tenantId,
        alertId: out2.alerts[0]!.alertId,
        kind: "left_site",
        priority: "high",
        assignmentId: out2.alerts[0]!.assignmentId,
        guardId: out2.alerts[0]!.guardId,
        siteId: A.siteId,
        resolvedAt: expect.any(String),
      },
    ]);
    expect(await eventsOf(id)).toEqual(["ZONE_EXIT", "ZONE_RETURN"]);
    const [alert] = await alertsOf(id);
    expect(alert.resolved_at).not.toBeNull();
    expect(alert.data).toMatchObject({ autoResolved: "ZONE_RETURN" });
    expect((await presence(id)).left_alert_id).toBeNull();
  });

  it("the sweep ends the grace with no new points, then finds the silence (amber, once)", async () => {
    const id = await shift(A);
    await ingestPingBatches(appDb, [await batch(A, id, [{ min: 30, where: OUTSIDE }])], at(30));
    expect((await checkPresence(appDb, A.tenantId, id, at(34))).alerts).toEqual([]);
    const r = await checkPresence(appDb, A.tenantId, id, at(35));
    expect(r.alerts.map((a) => a.kind)).toEqual(["left_site"]);
    expect(r.deltas).toMatchObject([{ zone: "left" }]);
    expect(r.nextCheckAt).toEqual(at(40));
    const lost = await checkPresence(appDb, A.tenantId, id, at(40));
    expect(lost.alerts).toMatchObject([{ kind: "tracking_lost", priority: "low" }]);
    expect(lost.nextCheckAt).toBeNull();
    expect((await checkPresence(appDb, A.tenantId, id, at(60))).alerts).toEqual([]);
    // The phone is heard again inside the site: both alerts close, both events recorded.
    const back = await ingestPingBatches(
      appDb,
      [await batch(A, id, [{ min: 61, where: INSIDE }])],
      at(61),
    );
    expect(back.deltas[0]).toMatchObject({ zone: "inside", tracking: "ok" });
    expect(back.resolved).toHaveLength(2);
    expect(await eventsOf(id)).toEqual([
      "ZONE_EXIT",
      "TRACKING_LOST",
      "TRACKING_RESUMED",
      "ZONE_RETURN",
    ]);
  });

  it("presence checks: asked when due, missed after the deadline (alert), skipped not stacked", async () => {
    const id = await shift(A, { plan: [at(60), at(62), at(300)] });
    await ingestPingBatches(appDb, [await batch(A, id, [{ min: 59, where: INSIDE }])], at(59));
    const ask = await checkPresence(appDb, A.tenantId, id, at(60));
    expect(ask.alerts).toEqual([]);
    let row = await presence(id);
    expect(row.presence_check_id).not.toBeNull();
    // Due by = asked + upload (2 min) + answer (3 min) + 1 min.
    expect(row.presence_due_by).toEqual(at(66));
    // The 62-minute check comes due while this one is open: skipped.
    await ingestPingBatches(appDb, [await batch(A, id, [{ min: 63, where: INSIDE }])], at(63));
    await checkPresence(appDb, A.tenantId, id, at(63));
    row = await presence(id);
    expect(row.presence_plan).toEqual([at(300)]);
    const miss = await checkPresence(appDb, A.tenantId, id, at(66));
    expect(miss.alerts).toMatchObject([{ kind: "presence_missed", priority: "low" }]);
    row = await presence(id);
    expect(row).toMatchObject({ presence_check_id: null, presence_missed: 1 });
    expect(await eventsOf(id)).toEqual(["PRESENCE_REQUESTED", "PRESENCE_MISSED"]);
  });

  it("the due index drives the sweep, and is rebuilt from the database on start", async () => {
    const id = await shift(A);
    await ingestPingBatches(appDb, [await batch(A, id, [{ min: 100, where: INSIDE }])], at(100));
    const index = new MemoryDueIndex();
    const r = await rebuildPresenceIndex(platformDb, appDb, index);
    expect(r.members).toBeGreaterThan(0);
    const member = presenceMember(A.tenantId, id);
    expect(index.items.get(member)).toBe(at(110).getTime());
    const sweep = await processDuePresence(appDb, index, at(110), { concurrency: 4 });
    expect(sweep.failed).toBe(0);
    expect(sweep.alerts.filter((a) => a.assignmentId === id).map((a) => a.kind)).toEqual([
      "tracking_lost",
    ]);
    expect(index.items.has(member)).toBe(false);
  });

  it("clock-out ends tracking: later points are dropped and the shift is no longer watched", async () => {
    const id = await shift(A);
    await q(`update shift_presence set clocked_out_at = $2 where assignment_id = $1`, [
      id,
      at(200),
    ]);
    const r = await ingestPingBatches(
      appDb,
      [await batch(A, id, [{ min: 201, where: INSIDE }])],
      at(201),
    );
    expect(r.stored).toBe(0);
    expect((await checkPresence(appDb, A.tenantId, id, at(300))).nextCheckAt).toBeNull();
  });

  it("a batch naming another company's shift does nothing", async () => {
    const idA = await shift(A);
    const forged = { ...(await batch(A, idA, [{ min: 5, where: OUTSIDE }])), tenantId: B.tenantId };
    const r = await ingestPingBatches(appDb, [forged], at(5));
    expect(r).toMatchObject({ stored: 0, deltas: [], alerts: [] });
    const rows = await q(`select count(*)::int as n from location_pings where assignment_id = $1`, [
      idA,
    ]);
    expect(rows.rows[0].n).toBe(0);
  });
});
