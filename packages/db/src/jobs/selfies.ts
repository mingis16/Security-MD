/**
 * Clock-in selfie jobs (spec §9.4), run by the worker:
 * - stampSelfie: after an event is stored, stamp the photo with guard, site, SERVER UTC time and
 *   coordinates, strip EXIF (sharp drops metadata unless asked to keep it), save the final copy and
 *   delete the raw upload. Safe to run twice.
 * - purgeOldSelfies: nightly, delete photos older than each company's retention (default 90 days).
 *   The event rows stay (append-only); only the photo goes. A per-company cursor means each night
 *   only looks at photos that crossed the line since last time.
 */
import { createHash } from "node:crypto";
import { REFERENCE_PHOTO_KEEP_AFTER_LEAVING_DAYS, TenantSettings } from "@guardops/shared";
import { and, asc, eq, gt, inArray, isNotNull, lte, or, sql } from "drizzle-orm";
import { type Db, newId, withTenant } from "../client";
import {
  attendanceEvents as ev,
  auditLogs,
  jobCursors,
  platformAuditLogs,
  sites,
  tenants,
  users,
} from "../schema";
import { faceKey, type ObjectStore, rawSelfieKey, selfieKeys } from "../storage";

export type StampOutcome = "stamped" | "already_done" | "missing" | "mismatch" | "no_selfie";

const esc = (s: string) =>
  s.replace(
    /[<>&'"]/g,
    (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[c]!,
  );

/** The watermark lines, also used by tests. */
export function watermarkLines(e: {
  guardName: string;
  siteName: string | null;
  receivedAt: Date;
  lon: number | null;
  lat: number | null;
  accuracyM: number | null;
}): string[] {
  const utc = e.receivedAt.toISOString().replace("T", " ").slice(0, 19) + " UTC";
  const where =
    e.lat != null && e.lon != null
      ? `${e.lat.toFixed(5)}, ${e.lon.toFixed(5)}${e.accuracyM != null ? ` ±${Math.round(e.accuracyM)} m` : ""}`
      : "no location";
  return [`${e.guardName} · ${e.siteName ?? "no site"}`, `${utc} · ${where}`];
}

export async function stampSelfie(
  appDb: Db,
  store: ObjectStore,
  job: { tenantId: string; eventId: string },
): Promise<StampOutcome> {
  const row = await withTenant(appDb, job.tenantId, async (tx) => {
    const [r] = await tx
      .select({
        selfieKey: ev.selfieKey,
        sha256: ev.selfieSha256,
        receivedAt: ev.serverReceivedAt,
        lon: sql<number | null>`ST_X(${ev.location})`,
        lat: sql<number | null>`ST_Y(${ev.location})`,
        accuracyM: ev.accuracyM,
        guardName: users.fullName,
        siteName: sites.name,
      })
      .from(ev)
      .innerJoin(users, eq(users.id, ev.guardId))
      .leftJoin(sites, eq(sites.id, ev.siteId))
      .where(eq(ev.id, job.eventId));
    return r ?? null;
  });
  if (!row?.selfieKey) return "no_selfie";
  const rawKey = rawSelfieKey(row.selfieKey);
  if (!rawKey || !row.selfieKey.startsWith(`tenants/${job.tenantId}/`)) return "no_selfie";

  const raw = await store.get(rawKey);
  if (!raw) return (await store.get(row.selfieKey)) ? "already_done" : "missing";
  if (createHash("sha256").update(raw).digest("hex") !== row.sha256) return "mismatch";

  const { default: sharp } = await import("sharp");
  const base = await sharp(raw)
    .rotate() // apply the EXIF orientation before EXIF is dropped
    .resize(640, 640, { fit: "inside", withoutEnlargement: true })
    .toBuffer({ resolveWithObject: true });
  const { width, height } = base.info;
  const lines = watermarkLines({
    ...row,
    lon: row.lon == null ? null : Number(row.lon),
    lat: row.lat == null ? null : Number(row.lat),
  });
  const fontPx = Math.max(12, Math.round(width / 32));
  const band = Math.round(fontPx * 2.9);
  const svg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${band}">
      <rect width="100%" height="100%" fill="#000" fill-opacity="0.55"/>
      ${lines
        .map(
          (l, i) =>
            `<text x="${Math.round(fontPx * 0.6)}" y="${Math.round(fontPx * (1.25 + i * 1.3))}" font-family="DejaVu Sans, Arial, sans-serif" font-size="${fontPx}" fill="#fff">${esc(l)}</text>`,
        )
        .join("")}
    </svg>`,
  );
  const out = await sharp(base.data)
    .composite([{ input: svg, top: Math.max(0, height - band), left: 0 }])
    .jpeg({ quality: 72, mozjpeg: true })
    .toBuffer();

  await store.put(row.selfieKey, new Uint8Array(out), "image/jpeg");
  await store.delete(rawKey);
  return "stamped";
}

export interface PurgeResult {
  tenants: number;
  deleted: number;
  failedTenants: string[];
}

export const SELFIE_PURGE_CURSOR = "selfies.purge";
const PAGE = 500;

export async function purgeOldSelfies(
  platformDb: Db,
  appDb: Db,
  store: ObjectStore,
  now: Date = new Date(),
): Promise<PurgeResult> {
  const result: PurgeResult = { tenants: 0, deleted: 0, failedTenants: [] };
  const all = await platformDb.transaction(async (tx) => {
    const rows = await tx.select({ id: tenants.id, settings: tenants.settings }).from(tenants);
    await tx.insert(platformAuditLogs).values({
      id: newId(),
      actorType: "system",
      actorId: null,
      actorName: "worker",
      action: "selfies.nightly_purge_scan",
      data: { tenants: rows.length },
    });
    return rows;
  });

  for (const t of all) {
    const days = TenantSettings.parse(t.settings ?? {}).attendance.selfieRetentionDays;
    const cutoff = new Date(now.getTime() - days * 86_400_000);
    try {
      let deleted = 0;
      for (;;) {
        // One short transaction per page: read the next photos past the cursor, delete them, move on.
        const page = await withTenant(appDb, t.id, async (tx) => {
          const [cur] = await tx
            .select({ position: jobCursors.position })
            .from(jobCursors)
            .where(eq(jobCursors.name, SELFIE_PURGE_CURSOR));
          const from = cur?.position ?? new Date(0);
          return {
            from,
            rows: await tx
              .select({ key: ev.selfieKey, at: ev.serverReceivedAt })
              .from(ev)
              .where(
                and(
                  isNotNull(ev.selfieKey),
                  gt(ev.serverReceivedAt, from),
                  lte(ev.serverReceivedAt, cutoff),
                ),
              )
              .orderBy(asc(ev.serverReceivedAt))
              .limit(PAGE),
          };
        });
        // A full page may end part-way through rows sharing one timestamp (one sync batch): leave
        // those for the next page so the strict `>` cursor never skips any.
        const full = page.rows.length === PAGE;
        const lastAt = page.rows.at(-1)?.at;
        let rows = page.rows;
        if (full && lastAt) {
          const before = rows.filter((r) => r.at.getTime() < lastAt.getTime());
          if (before.length) rows = before;
        }
        for (const r of rows) {
          if (!r.key?.startsWith(`tenants/${t.id}/`)) continue;
          await store.delete(r.key);
          const raw = rawSelfieKey(r.key);
          if (raw) await store.delete(raw);
          deleted += 1;
        }
        // Not full ⇒ everything up to the cutoff is done.
        const position = full ? rows.at(-1)!.at : cutoff;
        await withTenant(appDb, t.id, (tx) =>
          tx
            .insert(jobCursors)
            .values({ id: newId(), tenantId: t.id, name: SELFIE_PURGE_CURSOR, position })
            .onConflictDoUpdate({
              target: [jobCursors.tenantId, jobCursors.name],
              set: { position },
            }),
        );
        if (!full) break;
      }
      if (deleted > 0) {
        await withTenant(appDb, t.id, (tx) =>
          tx.insert(auditLogs).values({
            id: newId(),
            tenantId: t.id,
            actorType: "system",
            actorId: null,
            actorName: "worker",
            action: "attendance.selfies_purged",
            data: { deleted, retentionDays: days, before: cutoff.toISOString() },
          }),
        );
      }
      result.tenants += 1;
      result.deleted += deleted;
    } catch {
      result.failedTenants.push(t.id);
    }
  }
  return result;
}

// ── registered face photos (Phase 4, spec §9.4; DECISIONS D-041) ───────────────────────────────────

export type ReferenceOutcome = "saved" | "already_done" | "missing" | "mismatch";

/**
 * Moves a registered photo from its raw upload to `faces/…`: EXIF removed (sharp drops metadata),
 * orientation applied, resized to 640 px. No watermark band — it is compared face-to-face with
 * stamped clock-in photos. Safe to run twice.
 */
export async function processReferencePhoto(
  store: ObjectStore,
  job: { tenantId: string; guardId: string; photoId: string; sha256: string },
): Promise<ReferenceOutcome> {
  const keys = selfieKeys(job.tenantId, job.guardId, job.photoId);
  const final = faceKey(job.tenantId, job.guardId, job.photoId);
  const raw = await store.get(keys.raw);
  if (!raw) return (await store.get(final)) ? "already_done" : "missing";
  if (createHash("sha256").update(raw).digest("hex") !== job.sha256) return "mismatch";
  const { default: sharp } = await import("sharp");
  const out = await sharp(raw)
    .rotate()
    .resize(640, 640, { fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 80, mozjpeg: true })
    .toBuffer();
  await store.put(final, new Uint8Array(out), "image/jpeg");
  await store.delete(keys.raw);
  return "saved";
}

/**
 * Nightly: registered photos of guards who left — removed, or employment ended — more than
 * REFERENCE_PHOTO_KEEP_AFTER_LEAVING_DAYS ago are deleted (D-041).
 */
export async function purgeLeftGuardPhotos(
  platformDb: Db,
  appDb: Db,
  store: ObjectStore,
  now: Date = new Date(),
): Promise<PurgeResult> {
  const result: PurgeResult = { tenants: 0, deleted: 0, failedTenants: [] };
  const cutoff = new Date(now.getTime() - REFERENCE_PHOTO_KEEP_AFTER_LEAVING_DAYS * 86_400_000);
  const cutoffDate = cutoff.toISOString().slice(0, 10);
  const all = await platformDb.transaction(async (tx) => {
    const rows = await tx.select({ id: tenants.id }).from(tenants);
    await tx.insert(platformAuditLogs).values({
      id: newId(),
      actorType: "system",
      actorId: null,
      actorName: "worker",
      action: "faces.nightly_purge_scan",
      data: { tenants: rows.length },
    });
    return rows;
  });
  for (const t of all) {
    try {
      const gone = await withTenant(appDb, t.id, (tx) =>
        tx
          .select({
            id: users.id,
            key: users.referencePhotoKey,
            pending: users.pendingReferencePhotoKey,
          })
          .from(users)
          .where(
            and(
              or(isNotNull(users.referencePhotoKey), isNotNull(users.pendingReferencePhotoKey)),
              or(
                lte(users.deletedAt, cutoff),
                sql`${users.employmentEnd} IS NOT NULL AND ${users.employmentEnd} < ${cutoffDate}::date`,
              ),
            ),
          )
          .limit(1000),
      );
      for (const g of gone) {
        for (const key of [g.key, g.pending]) {
          if (key?.startsWith(`tenants/${t.id}/`)) await store.delete(key);
        }
      }
      if (gone.length) {
        await withTenant(appDb, t.id, async (tx) => {
          await tx
            .update(users)
            .set({
              referencePhotoKey: null,
              pendingReferencePhotoKey: null,
              referencePhotoStatus: "none",
            })
            .where(
              inArray(
                users.id,
                gone.map((g) => g.id),
              ),
            );
          await tx.insert(auditLogs).values({
            id: newId(),
            tenantId: t.id,
            actorType: "system",
            actorId: null,
            actorName: "worker",
            action: "staff.reference_photos_purged",
            data: { deleted: gone.length, leftBefore: cutoff.toISOString() },
          });
        });
      }
      result.tenants += 1;
      result.deleted += gone.length;
    } catch {
      result.failedTenants.push(t.id);
    }
  }
  return result;
}
