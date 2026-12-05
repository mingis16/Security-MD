/**
 * Missed-patrol detection (spec §10.5) — run by the worker every minute. A sorted set ("due index",
 * Redis in production) holds member `tenant:assignment` with score = when that shift's current slot
 * becomes missed. Only overdue members are looked at, so the work grows with overdue patrols, not with
 * the number of guards. Ticks never touch the index: when the worker wakes for a slot that was ticked,
 * it just finds nothing to mark and schedules the next one.
 */
import { createHash } from "node:crypto";
import {
  bitsToSlots,
  missedStreak,
  newlyMissed,
  PATROL_MEDIA_KEEP_DAYS,
  type SlotConfig,
  slotsToBits,
} from "@guardops/shared";
import { and, asc, eq, gt, isNotNull, lte, or, sql } from "drizzle-orm";
import { type Db, newId, withTenant } from "../client";
import {
  alerts,
  jobCursors,
  patrolLogs,
  patrolStatus,
  platformAuditLogs,
  tenants,
} from "../schema";
import { type ObjectStore, patrolMediaKeys, selfieKeys } from "../storage";

export interface DueIndex {
  add(member: string, at: Date): Promise<void>;
  /** Members whose time is ≤ now, earliest first. */
  due(now: Date, limit: number): Promise<string[]>;
  remove(member: string): Promise<void>;
}

/** In-memory index for tests and single-process dev. */
export class MemoryDueIndex implements DueIndex {
  readonly items = new Map<string, number>();
  async add(member: string, at: Date) {
    this.items.set(member, at.getTime());
  }
  async due(now: Date, limit: number) {
    return [...this.items.entries()]
      .filter(([, t]) => t <= now.getTime())
      .sort((a, b) => a[1] - b[1])
      .slice(0, limit)
      .map(([m]) => m);
  }
  async remove(member: string) {
    this.items.delete(member);
  }
}

export const patrolMember = (tenantId: string, assignmentId: string) =>
  `${tenantId}:${assignmentId}`;

export interface MissedAlert {
  alertId: string;
  tenantId: string;
  assignmentId: string;
  guardId: string;
  siteId: string;
  streak: number;
}

/**
 * Marks every closed, counted, unticked slot of one shift as missed, raises one alert when the
 * missed-in-a-row count reaches the shift's `alert_after`, and returns when to look again.
 */
export async function checkPatrol(
  appDb: Db,
  tenantId: string,
  assignmentId: string,
  now: Date,
): Promise<{ missed: number[]; nextCheckAt: Date | null; alert: MissedAlert | null }> {
  return withTenant(appDb, tenantId, async (tx) => {
    const [row] = await tx
      .select()
      .from(patrolStatus)
      .where(eq(patrolStatus.assignmentId, assignmentId))
      .for("update");
    if (!row) return { missed: [], nextCheckAt: null, alert: null };
    const cfg: SlotConfig = {
      startAt: row.startAt,
      endAt: row.endAt,
      intervalMinutes: row.intervalMin,
      earlyWindowMinutes: row.earlyMin,
      graceMinutes: row.graceMin,
    };
    const state = {
      first: row.firstSlot,
      last: row.lastSlot,
      completed: row.completedSlots,
      missed: row.missedSlots,
    };
    const { missed, nextCheckAt } = newlyMissed(cfg, state, now);
    let alert: MissedAlert | null = null;
    if (missed.length) {
      const bits = slotsToBits([...bitsToSlots(row.missedSlots), ...missed]);
      const streak = missedStreak(bits, Math.max(...missed));
      const raise = streak >= row.alertAfter && row.alertedStreak === 0;
      if (raise) {
        const alertId = newId();
        await tx.insert(alerts).values({
          id: alertId,
          tenantId,
          kind: "patrol_missed",
          priority: "high",
          siteId: row.siteId,
          guardId: row.guardId,
          assignmentId,
          data: { streak, slots: missed },
        });
        alert = {
          alertId,
          tenantId,
          assignmentId,
          guardId: row.guardId,
          siteId: row.siteId,
          streak,
        };
      }
      await tx
        .update(patrolStatus)
        .set({
          missedSlots: bits,
          missedCount: sql`${patrolStatus.missedCount} + ${missed.length}`,
          nextDueAt: nextCheckAt,
          ...(raise ? { alertedStreak: streak } : {}),
        })
        .where(eq(patrolStatus.assignmentId, assignmentId));
    } else if (row.nextDueAt?.getTime() !== nextCheckAt?.getTime()) {
      await tx
        .update(patrolStatus)
        .set({ nextDueAt: nextCheckAt })
        .where(eq(patrolStatus.assignmentId, assignmentId));
    }
    return { missed, nextCheckAt, alert };
  });
}

export interface PatrolSweepResult {
  checked: number;
  missedSlots: number;
  alerts: MissedAlert[];
  failed: number;
}

/**
 * One worker tick: look at overdue shifts only, then re-schedule each (or drop it when done). Shifts
 * are checked a few at a time in parallel: when a round closes for every guard at once, 1,000 shifts
 * one after another took ~20 s in the simulator.
 */
export async function processDuePatrols(
  appDb: Db,
  index: DueIndex,
  now: Date = new Date(),
  opts: { limit?: number; concurrency?: number } = {},
): Promise<PatrolSweepResult> {
  const out: PatrolSweepResult = { checked: 0, missedSlots: 0, alerts: [], failed: 0 };
  const queue = await index.due(now, opts.limit ?? 1000);
  const one = async (member: string) => {
    const [tenantId, assignmentId] = member.split(":");
    if (!tenantId || !assignmentId) {
      await index.remove(member);
      return;
    }
    try {
      const r = await checkPatrol(appDb, tenantId, assignmentId, now);
      out.checked++;
      out.missedSlots += r.missed.length;
      if (r.alert) out.alerts.push(r.alert);
      if (r.nextCheckAt) await index.add(member, r.nextCheckAt);
      else await index.remove(member);
    } catch {
      // Leave it in the index: it is retried on the next tick.
      out.failed++;
    }
  };
  let next = 0;
  const lanes = Array.from({ length: Math.max(1, opts.concurrency ?? 8) }, async () => {
    while (next < queue.length) await one(queue[next++]!);
  });
  await Promise.all(lanes);
  return out;
}

/** On worker start (spec §10.5): rebuild the index from the shifts still being watched. */
export async function rebuildPatrolIndex(
  platformDb: Db,
  appDb: Db,
  index: DueIndex,
): Promise<{ tenants: number; members: number }> {
  const all = await platformDb.transaction(async (tx) => {
    const rows = await tx.select({ id: tenants.id }).from(tenants);
    await tx.insert(platformAuditLogs).values({
      id: newId(),
      actorType: "system",
      actorId: null,
      actorName: "worker",
      action: "patrols.index_rebuild",
      data: { tenants: rows.length },
    });
    return rows;
  });
  let members = 0;
  for (const t of all) {
    const rows = await withTenant(appDb, t.id, (tx) =>
      tx
        .select({ id: patrolStatus.assignmentId, at: patrolStatus.nextDueAt })
        .from(patrolStatus)
        .where(isNotNull(patrolStatus.nextDueAt)),
    );
    for (const r of rows) {
      await index.add(patrolMember(t.id, r.id), r.at!);
      members++;
    }
  }
  return { tenants: all.length, members };
}

// ── patrol photos and voice notes ───────────────────────────────────────────────────────────────

/**
 * A patrol photo was uploaded raw (like a selfie): check its hash, turn it upright, shrink it, drop the
 * phone's metadata (EXIF: GPS, phone model) and save it as patrol evidence; delete the raw upload.
 */
export async function processPatrolPhoto(
  store: ObjectStore,
  job: { tenantId: string; guardId: string; photoId: string; sha256: string },
): Promise<"saved" | "already_done" | "missing" | "mismatch"> {
  const raw = selfieKeys(job.tenantId, job.guardId, job.photoId).raw;
  const final = patrolMediaKeys(job.tenantId, job.guardId, job.photoId).photo;
  const bytes = await store.get(raw);
  if (!bytes) return (await store.get(final)) ? "already_done" : "missing";
  if (createHash("sha256").update(bytes).digest("hex") !== job.sha256) return "mismatch";
  const { default: sharp } = await import("sharp");
  const out = await sharp(bytes)
    .rotate()
    .resize(1024, 1024, { fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 75, mozjpeg: true })
    .toBuffer();
  await store.put(final, new Uint8Array(out), "image/jpeg");
  await store.delete(raw);
  return "saved";
}

export const PATROL_MEDIA_PURGE_CURSOR = "patrol_media_purge";
const PAGE = 500;

/** Nightly: patrol photos and voice notes older than PATROL_MEDIA_KEEP_DAYS are deleted (D-055). */
export async function purgePatrolMedia(
  platformDb: Db,
  appDb: Db,
  store: ObjectStore,
  now: Date = new Date(),
): Promise<{ tenants: number; deleted: number; failedTenants: string[] }> {
  const result = { tenants: 0, deleted: 0, failedTenants: [] as string[] };
  const cutoff = new Date(now.getTime() - PATROL_MEDIA_KEEP_DAYS * 86_400_000);
  const all = await platformDb.transaction(async (tx) => {
    const rows = await tx.select({ id: tenants.id }).from(tenants);
    await tx.insert(platformAuditLogs).values({
      id: newId(),
      actorType: "system",
      actorId: null,
      actorName: "worker",
      action: "patrols.media_purge_scan",
      data: { tenants: rows.length },
    });
    return rows;
  });
  for (const t of all) {
    try {
      for (;;) {
        const page = await withTenant(appDb, t.id, async (tx) => {
          const [cur] = await tx
            .select({ position: jobCursors.position })
            .from(jobCursors)
            .where(eq(jobCursors.name, PATROL_MEDIA_PURGE_CURSOR));
          const from = cur?.position ?? new Date(0);
          return tx
            .select({ photo: patrolLogs.photoKey, voice: patrolLogs.voiceKey, at: patrolLogs.time })
            .from(patrolLogs)
            .where(
              and(
                or(isNotNull(patrolLogs.photoKey), isNotNull(patrolLogs.voiceKey)),
                gt(patrolLogs.time, from),
                lte(patrolLogs.time, cutoff),
              ),
            )
            .orderBy(asc(patrolLogs.time))
            .limit(PAGE);
        });
        const full = page.length === PAGE;
        const lastAt = page.at(-1)?.at;
        let rows = page;
        // Same rule as the selfie purge: never split rows sharing the last timestamp.
        if (full && lastAt) {
          const before = rows.filter((r) => r.at.getTime() < lastAt.getTime());
          if (before.length) rows = before;
        }
        for (const r of rows) {
          for (const key of [r.photo, r.voice]) {
            if (!key?.startsWith(`tenants/${t.id}/`)) continue;
            await store.delete(key);
            result.deleted++;
          }
        }
        const position = full ? rows.at(-1)!.at : cutoff;
        await withTenant(appDb, t.id, (tx) =>
          tx
            .insert(jobCursors)
            .values({ id: newId(), tenantId: t.id, name: PATROL_MEDIA_PURGE_CURSOR, position })
            .onConflictDoUpdate({
              target: [jobCursors.tenantId, jobCursors.name],
              set: { position },
            }),
        );
        if (!full) break;
      }
      result.tenants++;
    } catch {
      result.failedTenants.push(t.id);
    }
  }
  return result;
}
