import { Injectable } from "@nestjs/common";
import { type Tx } from "@guardops/db";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { RequestCtx, TenantPrincipal } from "../auth/principal.js";
import { AuditService } from "../audit/audit.service.js";
import { AppProblem } from "../common/problem.filter.js";
import { buildExport, type Cell, type ExportFile } from "../pay/export-file.js";
import { SiteScope } from "../tenancy/site-scope.service.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";

const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-31");

export const ReportQuery = z
  .object({
    from: IsoDate,
    to: IsoDate,
    groupBy: z.enum(["site", "client", "guard"]).default("site"),
    format: z.enum(["json", "csv", "xlsx"]).default("json"),
  })
  .refine((q) => q.to >= q.from, { message: "The end must be on or after the start", path: ["to"] })
  .refine(
    (q) =>
      (Date.parse(`${q.to}T00:00:00Z`) - Date.parse(`${q.from}T00:00:00Z`)) / 86_400_000 <= 366,
    { message: "Pick at most a year", path: ["to"] },
  );
export type ReportQuery = z.infer<typeof ReportQuery>;

export interface ReportRow {
  key: string;
  name: string;
  shifts: number;
  worked: number;
  absent: number;
  onLeave: number;
  lateShifts: number;
  lateMinutes: number;
  earlyLeaveMinutes: number;
  hoursWorked: number;
  patrolsDone: number;
  patrolsExpected: number;
  /** Whole percent, or null when no patrols were due. */
  patrolPercent: number | null;
}

/**
 * Reports (spec §12.2 Reports): attendance, lateness, patrols and hours by site, client or guard for a
 * date range (company time). Supervisors only see their own sites. CSV / Excel downloads.
 */
@Injectable()
export class ReportsService {
  constructor(
    private readonly tenantDb: TenantDb,
    private readonly scope: SiteScope,
    private readonly audit: AuditService,
  ) {}

  async attendanceRows(tx: Tx, p: TenantPrincipal, q: ReportQuery): Promise<ReportRow[]> {
    const ids = await this.scope.siteIds(tx, p);
    const siteCond: SQL =
      ids === null
        ? sql`true`
        : ids.length === 0
          ? sql`false`
          : sql`sh.site_id IN (${sql.join(
              ids.map((i) => sql`${i}::uuid`),
              sql`, `,
            )})`;
    const t = await tx.execute<{ timezone: string }>(
      sql`SELECT timezone FROM tenants WHERE id = ${p.tenantId}::uuid`,
    );
    const tz = t.rows[0]?.timezone ?? "UTC";
    const end = new Date(`${q.to}T00:00:00Z`);
    end.setUTCDate(end.getUTCDate() + 1);
    const from = sql`(${q.from}::date)::timestamp AT TIME ZONE ${tz}::text`;
    const to = sql`(${end.toISOString().slice(0, 10)}::date)::timestamp AT TIME ZONE ${tz}::text`;
    const group =
      q.groupBy === "guard"
        ? { key: sql`u.id::text`, name: sql`u.full_name` }
        : q.groupBy === "client"
          ? { key: sql`coalesce(c.id::text, '-')`, name: sql`coalesce(c.name, '(no client)')` }
          : { key: sql`si.id::text`, name: sql`si.name` };
    const r = await tx.execute<{
      key: string;
      name: string;
      shifts: number;
      worked: number;
      absent: number;
      on_leave: number;
      late_shifts: number;
      late_minutes: number;
      early_minutes: number;
      worked_minutes: number;
      patrols_done: number;
      patrols_expected: number;
    }>(sql`
      SELECT ${group.key} AS key, ${group.name} AS name,
             count(*)::int AS shifts,
             count(*) FILTER (WHERE a.status IN ('completed', 'late')
                                 OR (a.status = 'on_duty' AND a.end_at <= now()))::int AS worked,
             count(*) FILTER (WHERE a.status = 'no_show')::int AS absent,
             count(*) FILTER (WHERE a.status = 'on_leave')::int AS on_leave,
             count(*) FILTER (WHERE coalesce(a.late_minutes, 0) > 0)::int AS late_shifts,
             coalesce(sum(a.late_minutes), 0)::int AS late_minutes,
             coalesce(sum(a.early_leave_minutes), 0)::int AS early_minutes,
             coalesce(sum(extract(epoch FROM pr.clocked_out_at - pr.clocked_in_at) / 60)
                        FILTER (WHERE pr.clocked_out_at IS NOT NULL), 0)::int AS worked_minutes,
             coalesce(sum(ps.completed_count), 0)::int AS patrols_done,
             coalesce(sum(ps.expected_count), 0)::int AS patrols_expected
        FROM shift_assignments a
        JOIN shifts sh ON sh.id = a.shift_id
        JOIN sites si ON si.id = sh.site_id
        LEFT JOIN clients c ON c.id = si.client_id
        JOIN users u ON u.id = a.guard_id
        LEFT JOIN shift_presence pr ON pr.assignment_id = a.id
        LEFT JOIN patrol_status ps ON ps.assignment_id = a.id
       WHERE a.start_at >= ${from} AND a.start_at < ${to}
         AND a.status NOT IN ('replaced', 'cancelled') AND ${siteCond}
       GROUP BY 1, 2
       ORDER BY 2
       LIMIT 5000`);
    return r.rows.map((x) => ({
      key: x.key,
      name: x.name,
      shifts: x.shifts,
      worked: x.worked,
      absent: x.absent,
      onLeave: x.on_leave,
      lateShifts: x.late_shifts,
      lateMinutes: x.late_minutes,
      earlyLeaveMinutes: x.early_minutes,
      hoursWorked: Math.round(x.worked_minutes / 6) / 10,
      patrolsDone: x.patrols_done,
      patrolsExpected: x.patrols_expected,
      patrolPercent:
        x.patrols_expected > 0 ? Math.round((x.patrols_done * 100) / x.patrols_expected) : null,
    }));
  }

  attendance(p: TenantPrincipal, q: ReportQuery) {
    return this.tenantDb.run(p.tenantId, async (tx) => ({
      from: q.from,
      to: q.to,
      groupBy: q.groupBy,
      rows: await this.attendanceRows(tx, p, q),
    }));
  }

  exportAttendance(p: TenantPrincipal, q: ReportQuery, ctx: RequestCtx): Promise<ExportFile> {
    if (q.format === "json") throw new AppProblem("VALIDATION_FAILED", "Pick CSV or Excel");
    const format = q.format;
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const rows = await this.attendanceRows(tx, p, q);
      const header = [
        q.groupBy === "guard" ? "Guard" : q.groupBy === "client" ? "Client" : "Site",
        "Shifts",
        "Worked",
        "Absent",
        "On leave",
        "Late shifts",
        "Late minutes",
        "Left early (min)",
        "Hours worked",
        "Patrols done",
        "Patrols due",
        "Patrols %",
      ];
      const body: Cell[][] = rows.map((r) => [
        r.name,
        r.shifts,
        r.worked,
        r.absent,
        r.onLeave,
        r.lateShifts,
        r.lateMinutes,
        r.earlyLeaveMinutes,
        r.hoursWorked,
        r.patrolsDone,
        r.patrolsExpected,
        r.patrolPercent,
      ]);
      await this.audit.record(tx, {
        tenantId: p.tenantId,
        actor: { type: "user", id: p.userId },
        action: "reports.exported",
        targetType: "report",
        data: {
          report: "attendance",
          from: q.from,
          to: q.to,
          groupBy: q.groupBy,
          format,
          rows: rows.length,
        },
        ctx,
      });
      return buildExport(`attendance-${q.groupBy}-${q.from}-${q.to}`, format, header, body);
    });
  }
}
