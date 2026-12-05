/**
 * Phase 5 database rules and worker jobs (spec §10):
 * - patrol ticks (patrol_logs) are append-only evidence, kept 12 months, in a Timescale hypertable;
 * - a shift's counts can't contradict themselves (done = on time + late);
 * - the worker's missed-patrol check, index rebuild, patrol photo clean-up and 90-day media purge.
 */
import { createHash } from "node:crypto";
import pg from "pg";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db, newId } from "../src/client";
import {
  checkPatrol,
  MemoryDueIndex,
  PATROL_MEDIA_PURGE_CURSOR,
  patrolMember,
  processPatrolPhoto,
  purgePatrolMedia,
  rebuildPatrolIndex,
} from "../src/jobs/patrols";
import { type ObjectStore, patrolMediaKeys, selfieKeys } from "../src/storage";
import { asTenant, hasDocker, startTestDb, type TestDb } from "./support/pg";

class MemoryStore implements ObjectStore {
  readonly objects = new Map<string, Uint8Array>();
  async get(key: string) {
    return this.objects.get(key) ?? null;
  }
  async put(key: string, body: Uint8Array) {
    this.objects.set(key, body);
  }
  async delete(key: string) {
    this.objects.delete(key);
  }
}

const DAY = 86_400_000;

describe.skipIf(!hasDocker)("Phase 5 patrol tables and jobs", () => {
  let db: TestDb;
  let app: pg.Client;
  let appDb: Db;
  let platformDb: Db;
  const pools: pg.Pool[] = [];
  const tenantId = newId();
  const guardId = newId();
  const siteId = newId();
  const shiftId = newId();
  const assignmentId = newId();
  const square = `ST_GeomFromText('POLYGON((-13.231 8.465, -13.230 8.465, -13.230 8.466, -13.231 8.466, -13.231 8.465))', 4326)`;
  // A 4-hour shift that ended yesterday: 30-minute rounds → 7 slots (due +30 … +210 min).
  const start = new Date(Math.floor((Date.now() - 2 * DAY) / 60_000) * 60_000);
  const end = new Date(start.getTime() + 4 * 3600_000);

  const q = (sql: string, params: unknown[] = []) => db.admin.query(sql, params);
  const log = (id: string, at: Date, extra: Record<string, unknown> = {}) =>
    q(
      `insert into patrol_logs (time, id, tenant_id, assignment_id, guard_id, site_id, slot, status, decision,
         time_source, received_at, verification_score, payload, signature, photo_key, voice_key)
       values ($1, $2, $3, $4, $5, $6, 1, 'ON_TIME', 'accepted', 'server', $1, 100, '{}', 'sig', $7, $8)`,
      [at, id, tenantId, assignmentId, guardId, siteId, extra.photo ?? null, extra.voice ?? null],
    );

  beforeAll(async () => {
    db = await startTestDb();
    app = new pg.Client({ connectionString: db.appUrl });
    await app.connect();
    const a = createDb({ connectionString: db.appUrl, max: 4 });
    const p = createDb({ connectionString: db.platformUrl, max: 2 });
    appDb = a.db;
    platformDb = p.db;
    pools.push(a.pool, p.pool);
    await q(
      `insert into tenants (id, name, slug, country, timezone, currency) values ($1, 'Alpha', $2, 'SL', 'Africa/Freetown', 'SLE')`,
      [tenantId, `alpha-${tenantId.slice(-6)}`],
    );
    await q(
      `insert into users (id, tenant_id, role, full_name) values ($1, $2, 'GUARD', 'Guard')`,
      [guardId, tenantId],
    );
    await q(
      `insert into sites (id, tenant_id, name, timezone, geofence, center)
       values ($1, $2, 'Gate', 'Africa/Freetown', ${square}, ST_SetSRID(ST_MakePoint(-13.2305, 8.4655), 4326))`,
      [siteId, tenantId],
    );
    await q(
      `insert into shifts (id, tenant_id, site_id, start_at, end_at) values ($1, $2, $3, $4, $5)`,
      [shiftId, tenantId, siteId, start, end],
    );
    await q(
      `insert into shift_assignments (id, tenant_id, shift_id, guard_id, start_at, end_at, status)
       values ($1, $2, $3, $4, $5, $6, 'completed')`,
      [assignmentId, tenantId, shiftId, guardId, start, end],
    );
    // Slot 1 done; slots 2–7 never ticked. Watched from when slot 1 closed.
    await q(
      `insert into patrol_status (assignment_id, tenant_id, guard_id, site_id, start_at, end_at, interval_min,
         early_min, grace_min, mode, note_rule, alert_after, slot_count, first_slot, last_slot, expected_count,
         completed_count, on_time_count, completed_slots, next_due_at)
       values ($1, $2, $3, $4, $5, $6, 30, 5, 10, 'tick', 'optional', 2, 7, 1, 7, 7, 1, 1,
         ('1' || repeat('0', 127))::bit(128), $7)`,
      [
        assignmentId,
        tenantId,
        guardId,
        siteId,
        start,
        end,
        new Date(start.getTime() + 55 * 60_000),
      ],
    );
  }, 600_000);

  afterAll(async () => {
    await app?.end();
    await Promise.all(pools.map((p) => p.end()));
    await db?.stop();
  });

  it("patrol_logs is a Timescale hypertable with a 12-month retention policy", async () => {
    const h = await q(
      `select hypertable_name, compression_enabled from timescaledb_information.hypertables where hypertable_name = 'patrol_logs'`,
    );
    // No compression: Timescale refuses it on tables with row-level security (D-056).
    expect(h.rows).toEqual([{ hypertable_name: "patrol_logs", compression_enabled: false }]);
    const jobs = await q(
      `select config->>'drop_after' as drop_after from timescaledb_information.jobs
       where hypertable_name = 'patrol_logs' and proc_name = 'policy_retention'`,
    );
    expect(jobs.rows[0]?.drop_after).toMatch(/1 year|12 mon/);
  });

  it("ticks can't be changed or deleted, even by their own company", async () => {
    const id = newId();
    await log(id, new Date(start.getTime() + 31 * 60_000));
    for (const sql of [
      `update patrol_logs set status = 'LATE' where id = $1`,
      `delete from patrol_logs where id = $1`,
    ]) {
      await expect(asTenant(app, tenantId, () => app.query(sql, [id]))).rejects.toThrow();
    }
  });

  it("done must equal on time + late", async () => {
    await expect(
      q(`update patrol_status set completed_count = 5 where assignment_id = $1`, [assignmentId]),
    ).rejects.toThrow(/check/i);
  });

  it("the missed-patrol check marks closed slots, alerts once, then stops watching", async () => {
    const r = await checkPatrol(appDb, tenantId, assignmentId, new Date());
    expect(r.missed).toEqual([2, 3, 4, 5, 6, 7]);
    expect(r.nextCheckAt).toBeNull();
    expect(r.alert).toMatchObject({ guardId, siteId, streak: 6 });
    const s = await q(
      `select missed_count, alerted_streak, next_due_at, substring(missed_slots::text, 1, 8) as bits
       from patrol_status where assignment_id = $1`,
      [assignmentId],
    );
    expect(s.rows[0]).toEqual({
      missed_count: 6,
      alerted_streak: 6,
      next_due_at: null,
      bits: "01111110",
    });
    const again = await checkPatrol(appDb, tenantId, assignmentId, new Date());
    expect(again).toEqual({ missed: [], nextCheckAt: null, alert: null });
    const alerts = await q(`select kind, priority from alerts where assignment_id = $1`, [
      assignmentId,
    ]);
    expect(alerts.rows).toEqual([{ kind: "patrol_missed", priority: "high" }]);
  });

  it("another company can't see or check this shift", async () => {
    const other = newId();
    await q(
      `insert into tenants (id, name, slug, country, timezone, currency) values ($1, 'Beta', $2, 'SL', 'Africa/Freetown', 'SLE')`,
      [other, `beta-${other.slice(-6)}`],
    );
    const r = await checkPatrol(appDb, other, assignmentId, new Date());
    expect(r).toEqual({ missed: [], nextCheckAt: null, alert: null });
  });

  it("the index is rebuilt from the shifts still being watched", async () => {
    await q(`update patrol_status set next_due_at = $2 where assignment_id = $1`, [
      assignmentId,
      new Date(Date.now() + 60_000),
    ]);
    const index = new MemoryDueIndex();
    const r = await rebuildPatrolIndex(platformDb, appDb, index);
    expect(r.members).toBe(1);
    expect(index.items.has(patrolMember(tenantId, assignmentId))).toBe(true);
    await q(`update patrol_status set next_due_at = null where assignment_id = $1`, [assignmentId]);
  });

  it("patrol photos are checked, shrunk and stripped of phone details; the raw upload is deleted", async () => {
    const store = new MemoryStore();
    const jpeg = await sharp({
      create: { width: 2000, height: 1500, channels: 3, background: "#336699" },
    })
      .withExif({ IFD0: { Make: "Tecno", Model: "Camon" } })
      .jpeg()
      .toBuffer();
    const photoId = newId();
    const sha256 = createHash("sha256").update(jpeg).digest("hex");
    await store.put(selfieKeys(tenantId, guardId, photoId).raw, new Uint8Array(jpeg));
    expect(
      await processPatrolPhoto(store, { tenantId, guardId, photoId, sha256: "0".repeat(64) }),
    ).toBe("mismatch");
    expect(await processPatrolPhoto(store, { tenantId, guardId, photoId, sha256 })).toBe("saved");
    const saved = store.objects.get(patrolMediaKeys(tenantId, guardId, photoId).photo)!;
    const meta = await sharp(saved).metadata();
    expect(Math.max(meta.width!, meta.height!)).toBe(1024);
    expect(meta.exif).toBeUndefined();
    expect(store.objects.has(selfieKeys(tenantId, guardId, photoId).raw)).toBe(false);
    expect(await processPatrolPhoto(store, { tenantId, guardId, photoId, sha256 })).toBe(
      "already_done",
    );
  });

  it("photos and voice notes older than 90 days are deleted; newer ones stay", async () => {
    const store = new MemoryStore();
    const now = new Date();
    const old = patrolMediaKeys(tenantId, guardId, newId());
    const recent = patrolMediaKeys(tenantId, guardId, newId());
    for (const k of [old.photo, old.voice, recent.photo, recent.voice])
      await store.put(k, new Uint8Array(3));
    await log(newId(), new Date(now.getTime() - 100 * DAY), { photo: old.photo, voice: old.voice });
    await log(newId(), new Date(now.getTime() - 10 * DAY), {
      photo: recent.photo,
      voice: recent.voice,
    });

    const r = await purgePatrolMedia(platformDb, appDb, store, now);
    expect(r).toMatchObject({ deleted: 2, failedTenants: [] });
    expect([...store.objects.keys()].sort()).toEqual([recent.photo, recent.voice].sort());
    const cur = await q(`select position from job_cursors where tenant_id = $1 and name = $2`, [
      tenantId,
      PATROL_MEDIA_PURGE_CURSOR,
    ]);
    expect(cur.rows).toHaveLength(1);
    // Second night: nothing new to delete (the cursor remembers where it got to).
    expect((await purgePatrolMedia(platformDb, appDb, store, now)).deleted).toBe(0);
  });
});
