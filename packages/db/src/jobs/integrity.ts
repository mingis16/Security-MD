/**
 * Nightly integrity seals (SPEC §18 Phase 10 "optional hash chain", DECISIONS D-116).
 *
 * For each company and each UTC day with rows, the worker stores
 *   digest = sha256( previous seal's digest ‖ one line per row, in id order )
 * for attendance events and the activity log. Rows are append-only for the app already; a seal also
 * shows a change made directly in the database (a hand edit, a deleted row, an old copy restored),
 * because recomputing that day — and every later day, through the chain — no longer matches.
 *
 * Only columns that never change after the insert are covered. Times are written as epoch
 * microseconds and jsonb as Postgres' own canonical text, so the digest doesn't depend on settings.
 *
 * Runs on the platform role (reads every company; BYPASSRLS, audited by the caller).
 */
import { sql } from "drizzle-orm";
import { type Db, newId } from "../client";
import { platformAuditLogs } from "../schema";

export type SealKind = "attendance" | "audit";
export const SEAL_KINDS: readonly SealKind[] = ["attendance", "audit"];

const us = (col: string) => `(extract(epoch FROM ${col}) * 1000000)::bigint`;

/** Table, time column and the line for one row. Fixed text only — never user input. */
const SOURCES: Record<SealKind, { table: string; time: string; line: string }> = {
  attendance: {
    table: "attendance_events",
    time: "server_received_at",
    line: `concat_ws('|', id, guard_id, device_id, assignment_id, type, ${us("trusted_time")},
             ${us("server_received_at")}, decision, verification_score, verification_reasons::text,
             md5(payload), signature)`,
  },
  audit: {
    table: "audit_logs",
    time: "created_at",
    line: `concat_ws('|', id, actor_type, actor_id, actor_name, action, target_type, target_id,
             data::text, ${us("created_at")})`,
  },
};

const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/** One day's digest for one company, chained to `prev` (null for the first seal). */
async function digestOf(
  db: Db,
  kind: SealKind,
  tenantId: string,
  day: string,
  prev: string | null,
): Promise<{ rows: number; digest: string | null }> {
  const s = SOURCES[kind];
  const r = await db.execute<{ rows: number; digest: string | null }>(sql`
    SELECT count(*)::int AS rows,
           encode(sha256(convert_to(
             coalesce(${prev}::text, '') || E'\n' || string_agg(${sql.raw(s.line)}, E'\n' ORDER BY id),
             'UTF8')), 'hex') AS digest
      FROM ${sql.raw(s.table)}
     WHERE tenant_id = ${tenantId}::uuid
       AND ${sql.raw(s.time)} >= ${day}::date AND ${sql.raw(s.time)} < ${day}::date + 1`);
  return r.rows[0] ?? { rows: 0, digest: null };
}

export interface SealTotals {
  day: string;
  sealed: number;
  skipped: number;
}

/**
 * Seals one finished UTC day (default: yesterday) for every company with rows that day. Safe to run
 * twice: a day already sealed is skipped. Days are sealed in order, so run it for any missed day first
 * (`sealMissedDays`).
 */
export async function sealDay(platformDb: Db, day: string): Promise<SealTotals> {
  const totals: SealTotals = { day, sealed: 0, skipped: 0 };
  for (const kind of SEAL_KINDS) {
    const s = SOURCES[kind];
    const tenants = await platformDb.execute<{ tenant_id: string }>(sql`
      SELECT DISTINCT tenant_id FROM ${sql.raw(s.table)}
       WHERE ${sql.raw(s.time)} >= ${day}::date AND ${sql.raw(s.time)} < ${day}::date + 1`);
    for (const { tenant_id: tenantId } of tenants.rows) {
      const done = await platformDb.execute(sql`
        SELECT 1 FROM integrity_seals WHERE tenant_id = ${tenantId}::uuid AND kind = ${kind} AND day = ${day}::date`);
      if (done.rows.length) {
        totals.skipped++;
        continue;
      }
      const prev = await platformDb.execute<{ digest: string }>(sql`
        SELECT digest FROM integrity_seals
         WHERE tenant_id = ${tenantId}::uuid AND kind = ${kind} AND day < ${day}::date
         ORDER BY day DESC LIMIT 1`);
      const prevDigest = prev.rows[0]?.digest ?? null;
      const d = await digestOf(platformDb, kind, tenantId, day, prevDigest);
      if (!d.rows || !d.digest) continue;
      await platformDb.execute(sql`
        INSERT INTO integrity_seals (id, tenant_id, kind, day, row_count, digest, prev_digest)
        VALUES (${newId()}, ${tenantId}::uuid, ${kind}, ${day}::date, ${d.rows}, ${d.digest}, ${prevDigest})
        ON CONFLICT (tenant_id, kind, day) DO NOTHING`);
      totals.sealed++;
    }
  }
  return totals;
}

/**
 * Seals every finished day from the day after the newest seal (or `firstDay`) up to yesterday. The
 * worker calls this nightly, so a night the worker was down is caught up the next night.
 */
export async function sealMissedDays(
  platformDb: Db,
  now: Date,
  opts: { maxDays?: number; firstDay?: string } = {},
): Promise<SealTotals[]> {
  const yesterday = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1),
  );
  const last = await platformDb.execute<{ day: string | null }>(
    sql`SELECT max(day)::text AS day FROM integrity_seals`,
  );
  const from = last.rows[0]?.day
    ? new Date(Date.parse(`${last.rows[0].day}T00:00:00Z`) + 86_400_000)
    : opts.firstDay
      ? new Date(`${opts.firstDay}T00:00:00Z`)
      : yesterday;
  const out: SealTotals[] = [];
  if (from > yesterday) return out;
  // Reading across companies is recorded once per run (spec §7).
  await platformDb.insert(platformAuditLogs).values({
    id: newId(),
    actorType: "system",
    actorId: null,
    actorName: "worker",
    action: "integrity.seal",
    data: {
      from: isoDay(from),
      to: isoDay(yesterday),
      note: "seals attendance events and activity logs",
    },
  });
  for (
    let d = from, n = 0;
    d <= yesterday && n < (opts.maxDays ?? 31);
    d = new Date(d.getTime() + 86_400_000), n++
  ) {
    out.push(await sealDay(platformDb, isoDay(d)));
  }
  return out;
}

export interface SealProblem {
  kind: SealKind;
  day: string;
  problem: "changed" | "chain_broken";
  sealedRows: number;
  rowsNow: number;
}

/** Recomputes a company's seals. An empty list means nothing sealed has changed. */
export async function verifySeals(
  platformDb: Db,
  tenantId: string,
  opts: { from?: string } = {},
): Promise<{ checked: number; problems: SealProblem[] }> {
  const seals = await platformDb.execute<{
    kind: SealKind;
    day: string;
    row_count: number;
    digest: string;
    prev_digest: string | null;
  }>(sql`
    SELECT kind, day::text, row_count, digest, prev_digest FROM integrity_seals
     WHERE tenant_id = ${tenantId}::uuid AND day >= ${opts.from ?? "1970-01-01"}::date
     ORDER BY kind, day`);
  const problems: SealProblem[] = [];
  const lastDigest = new Map<SealKind, string>();
  for (const s of seals.rows) {
    const expectedPrev = lastDigest.get(s.kind);
    const d = await digestOf(platformDb, s.kind, tenantId, s.day, s.prev_digest);
    if (expectedPrev !== undefined && s.prev_digest !== expectedPrev) {
      problems.push({
        kind: s.kind,
        day: s.day,
        problem: "chain_broken",
        sealedRows: s.row_count,
        rowsNow: d.rows,
      });
    } else if (d.digest !== s.digest) {
      problems.push({
        kind: s.kind,
        day: s.day,
        problem: "changed",
        sealedRows: s.row_count,
        rowsNow: d.rows,
      });
    }
    lastDigest.set(s.kind, s.digest);
  }
  return { checked: seals.rows.length, problems };
}
