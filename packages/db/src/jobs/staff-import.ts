/**
 * Bulk staff import (spec §12.2): upsert guards by badge number (DECISIONS D-023), with salary.
 * The API checks the file and shows a preview; the worker calls `importStaffBatch` in batches.
 * Each row runs in its own savepoint, so one bad row (e.g. a phone number someone else has) is
 * reported in plain words and the rest still import.
 */
import type { ImportRowOk } from "@guardops/shared";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { type Db, newId, type Tx, withTenant } from "../client";
import { auditLogs, importJobs, sites, staffCompensation, tenants, users } from "../schema";
import { guardLimitText, guardRoom } from "./billing";

export interface ImportBatchOptions {
  tenantId: string;
  currency: string;
  actorId: string | null;
  fileName: string;
  /** Salary start date when the row has none: the start of the current pay period. */
  defaultSalaryFrom: string;
  /** Lower-cased site name → site id. */
  sitesByName: Map<string, string>;
  /** Only people who may change pay (pay.write) can import salaries. */
  canSetPay: boolean;
}

export interface ImportBatchResult {
  created: number;
  updated: number;
  salaryChanges: number;
  failed: { row: number; column: string; message: string }[];
}

function pgCode(err: unknown): { code?: string; constraint?: string } {
  const e = (err as { cause?: unknown })?.cause ?? err;
  return e as { code?: string; constraint?: string };
}

export async function importStaffBatch(
  tx: Tx,
  rows: readonly ImportRowOk[],
  o: ImportBatchOptions,
): Promise<ImportBatchResult> {
  const result: ImportBatchResult = { created: 0, updated: 0, salaryChanges: 0, failed: [] };
  if (rows.length === 0) return result;

  const existing = await tx
    .select({ id: users.id, badgeNumber: users.badgeNumber, role: users.role })
    .from(users)
    .where(
      and(
        inArray(
          users.badgeNumber,
          rows.map((r) => r.badgeNumber),
        ),
        isNull(users.deletedAt),
      ),
    );
  const byBadge = new Map(existing.map((u) => [u.badgeNumber!, u]));

  const current = existing.length
    ? await tx
        .selectDistinctOn([staffCompensation.userId], {
          userId: staffCompensation.userId,
          amountMinor: staffCompensation.amountMinor,
        })
        .from(staffCompensation)
        .where(
          inArray(
            staffCompensation.userId,
            existing.map((u) => u.id),
          ),
        )
        .orderBy(
          staffCompensation.userId,
          desc(staffCompensation.effectiveFrom),
          desc(staffCompensation.createdAt),
        )
    : [];
  const salaryOf = new Map(current.map((c) => [c.userId, c.amountMinor]));

  // Plan limit (Phase 9, D-105): new guards beyond the plan's guard limit are refused row by row.
  const room = await guardRoom(tx);
  let left = room.left;

  for (const row of rows) {
    const found = byBadge.get(row.badgeNumber);
    if (!found && left <= 0) {
      result.failed.push({
        row: row.row,
        column: "Badge number",
        message: guardLimitText(room.limit ?? 0),
      });
      continue;
    }
    if (found && found.role !== "GUARD") {
      result.failed.push({
        row: row.row,
        column: "Badge number",
        message: "This badge number belongs to someone who is not a guard",
      });
      continue;
    }
    let homeSiteId: string | null = null;
    if (row.homeSite) {
      homeSiteId = o.sitesByName.get(row.homeSite.toLowerCase()) ?? null;
      if (!homeSiteId) {
        result.failed.push({
          row: row.row,
          column: "Site",
          message: "There is no site with this name",
        });
        continue;
      }
    }

    try {
      await tx.transaction(async (sp) => {
        let userId: string;
        const profile = {
          fullName: row.fullName,
          phone: row.phone,
          preferredLanguage: row.language,
          ...(row.employmentStart && { employmentStart: row.employmentStart }),
          ...(homeSiteId && { homeSiteId }),
        };
        if (found) {
          userId = found.id;
          await sp.update(users).set(profile).where(eq(users.id, userId));
        } else {
          userId = newId();
          left -= 1;
          await sp.insert(users).values({
            id: userId,
            tenantId: o.tenantId,
            role: "GUARD",
            badgeNumber: row.badgeNumber,
            ...profile,
          });
        }

        let salaryChanged = false;
        if (o.canSetPay && row.salaryMinor !== null) {
          const amount = BigInt(row.salaryMinor);
          if (salaryOf.get(userId) !== amount) {
            await sp.insert(staffCompensation).values({
              id: newId(),
              tenantId: o.tenantId,
              userId,
              effectiveFrom: row.salaryFrom ?? o.defaultSalaryFrom,
              amountMinor: amount,
              currency: o.currency,
              allowances: [],
              reason: `Imported from ${o.fileName}`,
              source: "import",
              createdBy: o.actorId,
            });
            salaryChanged = true;
          }
        }

        await sp.insert(auditLogs).values({
          id: newId(),
          tenantId: o.tenantId,
          actorType: o.actorId ? "user" : "system",
          actorId: o.actorId,
          action: found ? "staff.import_updated" : "staff.import_created",
          targetType: "user",
          targetId: userId,
          data: {
            fileName: o.fileName,
            row: row.row,
            badgeNumber: row.badgeNumber,
            ...(salaryChanged && {
              salary: { amountMinor: row.salaryMinor, currency: o.currency },
            }),
          },
        });

        if (found) result.updated++;
        else result.created++;
        if (salaryChanged) {
          result.salaryChanges++;
          salaryOf.set(userId, BigInt(row.salaryMinor!));
        }
        if (!found)
          byBadge.set(row.badgeNumber, { id: userId, badgeNumber: row.badgeNumber, role: "GUARD" });
      });
    } catch (err) {
      const pg = pgCode(err);
      const message =
        pg.code === "23505" && pg.constraint === "users_tenant_phone_key"
          ? "This phone number is already used by someone else"
          : pg.code === "23505"
            ? "This badge number is used twice"
            : "This row could not be saved";
      result.failed.push({
        row: row.row,
        column: pg.constraint === "users_tenant_phone_key" ? "Phone" : "Badge number",
        message,
      });
    }
  }
  return result;
}

export const IMPORT_BATCH_SIZE = 200;

/**
 * Runs a queued import job to the end (the worker calls this). Each batch is its own transaction, so
 * progress is visible while it runs and a crash keeps the batches already done.
 */
export async function runStaffImportJob(db: Db, tenantId: string, jobId: string): Promise<void> {
  const job = await withTenant(db, tenantId, async (tx) => {
    const [j] = await tx
      .update(importJobs)
      .set({ status: "running", startedAt: new Date() })
      .where(and(eq(importJobs.id, jobId), eq(importJobs.status, "queued")))
      .returning();
    return j ?? null;
  });
  if (!job) return; // already running, done or cancelled

  try {
    const { currency, timezone, sitesByName } = await withTenant(db, tenantId, async (tx) => {
      const [t] = await tx
        .select({ currency: tenants.currency, timezone: tenants.timezone })
        .from(tenants);
      const list = await tx
        .select({ id: sites.id, name: sites.name })
        .from(sites)
        .where(isNull(sites.deletedAt));
      return {
        currency: t!.currency,
        timezone: t!.timezone,
        sitesByName: new Map(list.map((x) => [x.name.toLowerCase(), x.id])),
      };
    });
    const rows = job.rows as ImportRowOk[];
    const canSetPay = job.summary.canSetPay === true;
    const totals = {
      created: 0,
      updated: 0,
      salaryChanges: 0,
      failed: [] as ImportBatchResult["failed"],
    };
    for (let i = 0; i < rows.length; i += IMPORT_BATCH_SIZE) {
      const batch = rows.slice(i, i + IMPORT_BATCH_SIZE);
      await withTenant(db, tenantId, async (tx) => {
        const r = await importStaffBatch(tx, batch, {
          tenantId,
          currency,
          actorId: job.createdBy,
          fileName: job.fileName,
          defaultSalaryFrom: payPeriodStart(new Date(), timezone),
          sitesByName,
          canSetPay,
        });
        totals.created += r.created;
        totals.updated += r.updated;
        totals.salaryChanges += r.salaryChanges;
        totals.failed.push(...r.failed);
        await tx
          .update(importJobs)
          .set({
            processed: Math.min(i + batch.length, rows.length),
            createdCount: totals.created,
            updatedCount: totals.updated,
            failedCount: totals.failed.length,
          })
          .where(eq(importJobs.id, jobId));
      });
    }
    await withTenant(db, tenantId, async (tx) => {
      await tx
        .update(importJobs)
        .set({
          status: "done",
          finishedAt: new Date(),
          errors: [...job.errors, ...totals.failed],
          summary: { ...job.summary, salaryChanges: totals.salaryChanges },
        })
        .where(eq(importJobs.id, jobId));
      await tx.insert(auditLogs).values({
        id: newId(),
        tenantId,
        actorType: job.createdBy ? "user" : "system",
        actorId: job.createdBy,
        action: "staff.import_completed",
        targetType: "import_job",
        targetId: jobId,
        data: {
          fileName: job.fileName,
          created: totals.created,
          updated: totals.updated,
          failed: totals.failed.length,
          salaryChanges: totals.salaryChanges,
        },
      });
    });
  } catch (err) {
    await withTenant(db, tenantId, (tx) =>
      tx
        .update(importJobs)
        .set({ status: "failed", finishedAt: new Date() })
        .where(eq(importJobs.id, jobId)),
    );
    throw err;
  }
}

/** First day of the current monthly pay period in a timezone (spec §11.1 "Starts from"). */
export function payPeriodStart(now: Date, timezone: string): string {
  const local = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
  }).format(now); // "2026-12"
  return `${local.slice(0, 7)}-01`;
}
