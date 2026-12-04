import { Inject, Injectable } from "@nestjs/common";
import { newId, schema } from "@guardops/db";
import {
  can,
  type ImportColumnKey,
  type ImportRowError,
  type ImportRowOk,
  mapImportHeaders,
  MAX_IMPORT_ROWS,
  parseImportRow,
} from "@guardops/shared";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { AuditService } from "../audit/audit.service.js";
import type { RequestCtx, TenantPrincipal } from "../auth/principal.js";
import { AppProblem } from "../common/problem.filter.js";
import { JobQueue } from "../queue/job-queue.js";
import { Storage, tenantKey } from "../storage/storage.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import { readSheet } from "./spreadsheet.js";

export const MAX_IMPORT_BYTES = 5 * 1024 * 1024;

/**
 * Bulk staff import (spec §12.2): upload → check every row → preview with plain-words errors and a dry
 * run ("42 new, 3 updated") → run in the worker → results. Matches people by badge number (D-023).
 */
@Injectable()
export class ImportsService {
  constructor(
    private readonly tenantDb: TenantDb,
    private readonly audit: AuditService,
    @Inject(Storage) private readonly storage: Storage,
    private readonly queue: JobQueue,
  ) {}

  async upload(
    p: TenantPrincipal,
    fileName: string,
    contentType: string,
    body: Buffer,
    ctx: RequestCtx,
  ) {
    if (body.length === 0) throw new AppProblem("VALIDATION_FAILED", "The file is empty");
    if (body.length > MAX_IMPORT_BYTES)
      throw new AppProblem("VALIDATION_FAILED", "The file is too big (most: 5 MB)");
    const sheet = await readSheet(fileName, contentType, body);
    if (!sheet) {
      throw new AppProblem(
        "VALIDATION_FAILED",
        "We can't read this file. Save it as .xlsx or .csv and try again",
      );
    }
    if (sheet.length < 2) throw new AppProblem("VALIDATION_FAILED", "The file has no staff rows");
    if (sheet.length - 1 > MAX_IMPORT_ROWS) {
      throw new AppProblem(
        "VALIDATION_FAILED",
        `The file has too many rows (most: ${MAX_IMPORT_ROWS})`,
      );
    }

    const { columns, missing, unknown } = mapImportHeaders(sheet[0]!);
    if (missing.length > 0) {
      throw new AppProblem("VALIDATION_FAILED", `These columns are missing: ${missing.join(", ")}`);
    }

    return this.tenantDb.run(p.tenantId, async (tx) => {
      const [company] = await tx.select({ currency: schema.tenants.currency }).from(schema.tenants);
      const currency = company!.currency;
      const errors: ImportRowError[] = [];
      const ok: ImportRowOk[] = [];
      const seenBadge = new Map<string, number>();
      const seenPhone = new Map<string, number>();

      sheet.slice(1).forEach((cells, i) => {
        const rowNo = i + 2; // spreadsheet row number (row 1 is the header)
        const values: Partial<Record<ImportColumnKey, string>> = {};
        columns.forEach((key, c) => {
          if (key) values[key] = cells[c] ?? "";
        });
        const r = parseImportRow(rowNo, values, currency);
        if (!r.ok) {
          errors.push(...r.errors);
          return;
        }
        const dupBadge = seenBadge.get(r.value.badgeNumber);
        if (dupBadge) {
          errors.push({
            row: rowNo,
            column: "Badge number",
            message: `Same badge number as row ${dupBadge}`,
          });
          return;
        }
        if (r.value.phone) {
          const dupPhone = seenPhone.get(r.value.phone);
          if (dupPhone) {
            errors.push({
              row: rowNo,
              column: "Phone",
              message: `Same phone number as row ${dupPhone}`,
            });
            return;
          }
          seenPhone.set(r.value.phone, rowNo);
        }
        seenBadge.set(r.value.badgeNumber, rowNo);
        ok.push(r.value);
      });

      // Site names must match existing sites.
      const siteRows = await tx
        .select({ name: schema.sites.name })
        .from(schema.sites)
        .where(isNull(schema.sites.deletedAt));
      const siteNames = new Set(siteRows.map((s) => s.name.toLowerCase()));
      // Phones that already belong to a different person.
      const phones = ok.map((r) => r.phone).filter((x): x is string => !!x);
      const owners = phones.length
        ? await tx
            .select({ phone: schema.users.phone, badge: schema.users.badgeNumber })
            .from(schema.users)
            .where(and(inArray(schema.users.phone, phones), isNull(schema.users.deletedAt)))
        : [];
      const phoneOwner = new Map(owners.map((o) => [o.phone!, o.badge]));
      const existing = await tx
        .select({ badge: schema.users.badgeNumber, role: schema.users.role })
        .from(schema.users)
        .where(
          and(
            inArray(schema.users.badgeNumber, ok.length ? ok.map((r) => r.badgeNumber) : ["-"]),
            isNull(schema.users.deletedAt),
          ),
        );
      const existingRole = new Map(existing.map((e) => [e.badge!, e.role]));

      const valid: ImportRowOk[] = [];
      for (const r of ok) {
        if (r.homeSite && !siteNames.has(r.homeSite.toLowerCase())) {
          errors.push({ row: r.row, column: "Site", message: "There is no site with this name" });
          continue;
        }
        const owner = r.phone ? phoneOwner.get(r.phone) : undefined;
        if (owner !== undefined && owner !== r.badgeNumber) {
          errors.push({
            row: r.row,
            column: "Phone",
            message: "This phone number is already used by someone else",
          });
          continue;
        }
        const role = existingRole.get(r.badgeNumber);
        if (role && role !== "GUARD") {
          errors.push({
            row: r.row,
            column: "Badge number",
            message: "This badge number belongs to someone who is not a guard",
          });
          continue;
        }
        valid.push(r);
      }
      errors.sort((a, b) => a.row - b.row);

      const canSetPay = can(p.role, "pay.write");
      const withSalary = valid.filter((r) => r.salaryMinor !== null).length;
      const summary = {
        newStaff: valid.filter((r) => !existingRole.has(r.badgeNumber)).length,
        updatedStaff: valid.filter((r) => existingRole.has(r.badgeNumber)).length,
        withSalary,
        canSetPay,
        /** Salaries in the file are skipped for people who can't set pay. */
        salaryIgnored: withSalary > 0 && !canSetPay,
        unknownColumns: unknown,
      };

      const id = newId();
      const key = tenantKey(
        p.tenantId,
        "imports",
        `${id}${fileName.toLowerCase().endsWith(".xlsx") ? ".xlsx" : ".csv"}`,
      );
      await this.storage.put(key, body, contentType || "application/octet-stream");
      await tx.insert(schema.importJobs).values({
        id,
        tenantId: p.tenantId,
        fileName: fileName.slice(0, 200),
        fileKey: key,
        totalRows: sheet.length - 1,
        validRows: valid.length,
        rows: valid,
        errors,
        summary,
        createdBy: p.userId,
      });
      await this.audit.record(tx, {
        tenantId: p.tenantId,
        actor: { type: "user", id: p.userId },
        action: "staff.import_uploaded",
        targetType: "import_job",
        targetId: id,
        data: { fileName, rows: sheet.length - 1, valid: valid.length, errors: errors.length },
        ctx,
      });
      return this.view({
        id,
        status: "previewed",
        fileName,
        totalRows: sheet.length - 1,
        validRows: valid.length,
        errors,
        summary,
        processed: 0,
        createdCount: 0,
        updatedCount: 0,
        failedCount: 0,
        createdAt: new Date(),
        startedAt: null,
        finishedAt: null,
        rows: valid,
      });
    });
  }

  private view(j: {
    id: string;
    status: string;
    fileName: string;
    totalRows: number;
    validRows: number;
    errors: ImportRowError[];
    summary: Record<string, unknown>;
    processed: number;
    createdCount: number;
    updatedCount: number;
    failedCount: number;
    createdAt: Date;
    startedAt: Date | null;
    finishedAt: Date | null;
    rows?: unknown[];
  }) {
    return {
      id: j.id,
      status: j.status,
      fileName: j.fileName,
      totalRows: j.totalRows,
      validRows: j.validRows,
      summary: j.summary,
      processed: j.processed,
      createdCount: j.createdCount,
      updatedCount: j.updatedCount,
      failedCount: j.failedCount,
      createdAt: j.createdAt,
      startedAt: j.startedAt,
      finishedAt: j.finishedAt,
      errorCount: j.errors.length,
      /** First 500 problems; the full list downloads as CSV. */
      errors: j.errors.slice(0, 500),
      /** A few rows so people can check the columns were read correctly. */
      sample: (j.rows ?? []).slice(0, 10),
    };
  }

  async get(p: TenantPrincipal, id: string) {
    const j = await this.tenantDb.run(p.tenantId, async (tx) => {
      const [row] = await tx.select().from(schema.importJobs).where(eq(schema.importJobs.id, id));
      return row;
    });
    if (!j) throw new AppProblem("NOT_FOUND");
    return this.view(j);
  }

  async list(p: TenantPrincipal) {
    const rows = await this.tenantDb.run(p.tenantId, (tx) =>
      tx.select().from(schema.importJobs).orderBy(desc(schema.importJobs.createdAt)).limit(20),
    );
    return rows.map((j) => ({ ...this.view(j), errors: [], sample: [] }));
  }

  /** Every problem as a CSV people can open in Excel and fix. */
  async errorsCsv(p: TenantPrincipal, id: string) {
    const j = await this.tenantDb.run(p.tenantId, async (tx) => {
      const [row] = await tx
        .select({ errors: schema.importJobs.errors })
        .from(schema.importJobs)
        .where(eq(schema.importJobs.id, id));
      return row;
    });
    if (!j) throw new AppProblem("NOT_FOUND");
    const q = (s: string | number) => `"${String(s).replace(/"/g, '""')}"`;
    return [
      "Row,Column,Problem",
      ...j.errors.map((e) => [q(e.row), q(e.column), q(e.message)].join(",")),
    ].join("\n");
  }

  /** Start the import. The worker does the work; the page polls `get` for progress. */
  async run(p: TenantPrincipal, id: string, ctx: RequestCtx) {
    const job = await this.tenantDb.run(p.tenantId, async (tx) => {
      const [j] = await tx
        .update(schema.importJobs)
        .set({ status: "queued" })
        .where(and(eq(schema.importJobs.id, id), eq(schema.importJobs.status, "previewed")))
        .returning();
      if (!j) throw new AppProblem("CONFLICT", "This import has already started");
      // Pay permission is decided by whoever presses Run, not whoever uploaded.
      const canSetPay = can(p.role, "pay.write");
      await tx
        .update(schema.importJobs)
        .set({ summary: { ...j.summary, canSetPay } })
        .where(eq(schema.importJobs.id, id));
      await this.audit.record(tx, {
        tenantId: p.tenantId,
        actor: { type: "user", id: p.userId },
        action: "staff.import_started",
        targetType: "import_job",
        targetId: id,
        data: { rows: j.validRows, canSetPay },
        ctx,
      });
      return { ...j, status: "queued" };
    });
    await this.queue.enqueueImport(p.tenantId, id);
    return this.view(job);
  }

  async cancel(p: TenantPrincipal, id: string) {
    await this.tenantDb.run(p.tenantId, async (tx) => {
      const done = await tx
        .update(schema.importJobs)
        .set({ status: "cancelled", rows: [] })
        .where(and(eq(schema.importJobs.id, id), eq(schema.importJobs.status, "previewed")))
        .returning({ id: schema.importJobs.id });
      if (done.length === 0) throw new AppProblem("CONFLICT", "This import has already started");
    });
  }
}
