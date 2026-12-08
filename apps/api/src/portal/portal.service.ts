import { Injectable } from "@nestjs/common";
import { buildDailyReport, dailyReportPdf, type Tx } from "@guardops/db";
import { PHOTO_CONSENT_CLIENTS_VERSION, TenantSettings } from "@guardops/shared";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { TenantPrincipal } from "../auth/principal.js";
import { requireFeature } from "../billing/plan-gate.js";
import { AppProblem } from "../common/problem.filter.js";
import type { ExportFile } from "../pay/export-file.js";
import { Storage, tenantKey } from "../storage/storage.js";
import { SiteScope } from "../tenancy/site-scope.service.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";

const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-31");
export const RangeQuery = z
  .object({ from: IsoDate, to: IsoDate })
  .refine((q) => q.to >= q.from, { message: "The end must be on or after the start", path: ["to"] })
  .refine(
    (q) => (Date.parse(`${q.to}T00:00:00Z`) - Date.parse(`${q.from}T00:00:00Z`)) / 86_400_000 <= 92,
    { message: "Pick at most 3 months", path: ["to"] },
  );
export const DateQuery = z.object({ date: IsoDate });

/** Issues a client sees, in plain words (no internal ladders, no guard locations). */
const ISSUE_KINDS = [
  "late",
  "absent",
  "sos",
  "left_site",
  "patrol_missed",
  "patrol_issue",
  "wellness_missed",
] as const;

/**
 * The client portal (spec §12.3; Phase 8, D-093): a client contact (CLIENT_VIEWER) sees only their
 * client's sites — who is on duty now (names and clock-in photos unless the company switched them
 * off), history, issues, and the daily PDF. Read-only.
 */
@Injectable()
export class PortalService {
  constructor(
    private readonly tenantDb: TenantDb,
    private readonly scope: SiteScope,
    private readonly storage: Storage,
  ) {}

  private async context(tx: Tx, p: TenantPrincipal) {
    await requireFeature(tx, "clientPortal"); // plan switch (D-105)
    const ids = (await this.scope.siteIds(tx, p)) ?? [];
    const meta = await tx.execute<{
      company: string;
      timezone: string;
      settings: unknown;
      client_id: string | null;
      client: string | null;
    }>(sql`
      SELECT t.name AS company, t.timezone, t.settings, u.client_id, c.name AS client
        FROM users u JOIN tenants t ON t.id = u.tenant_id
        LEFT JOIN clients c ON c.id = u.client_id
       WHERE u.id = ${p.userId}::uuid`);
    const m = meta.rows[0];
    if (!m) throw new AppProblem("NOT_FOUND");
    const s = TenantSettings.parse(m.settings ?? {});
    const siteCond = (col: SQL): SQL =>
      ids.length
        ? sql`${col} IN (${sql.join(
            ids.map((i) => sql`${i}::uuid`),
            sql`, `,
          )})`
        : sql`false`;
    return {
      ids,
      siteCond,
      company: m.company,
      timezone: m.timezone,
      clientId: m.client_id,
      client: m.client,
      portal: s.portal,
      selfieKeepDays: s.attendance.selfieRetentionDays,
    };
  }

  overview(p: TenantPrincipal) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const c = await this.context(tx, p);
      const sites = await tx.execute<{ id: string; name: string; address: string | null }>(sql`
        SELECT id, name, address FROM sites
         WHERE ${c.siteCond(sql`id`)} AND deleted_at IS NULL ORDER BY name`);
      const onDuty = await tx.execute<{
        assignment_id: string;
        site_id: string;
        full_name: string;
        clocked_in_at: Date;
        end_at: Date;
        done: number | null;
        expected: number | null;
        selfie_key: string | null;
        consent: number | null;
      }>(sql`
        SELECT pr.assignment_id, pr.site_id, u.full_name, pr.clocked_in_at, pr.end_at,
               ps.completed_count AS done, ps.expected_count AS expected,
               u.photo_consent_version AS consent,
               (SELECT e.selfie_key FROM attendance_events e
                 WHERE e.assignment_id = pr.assignment_id AND e.type = 'CLOCK_IN'
                   AND e.decision <> 'rejected' AND e.selfie_key IS NOT NULL
                 ORDER BY e.trusted_time LIMIT 1) AS selfie_key
          FROM shift_presence pr
          JOIN users u ON u.id = pr.guard_id
          LEFT JOIN patrol_status ps ON ps.assignment_id = pr.assignment_id
         WHERE pr.clocked_out_at IS NULL AND ${c.siteCond(sql`pr.site_id`)}
         ORDER BY pr.clocked_in_at`);
      const tz = c.timezone;
      const today = await tx.execute<{
        booked: number;
        absent: number;
        late: number;
      }>(sql`
        SELECT count(*)::int AS booked,
               count(*) FILTER (WHERE a.status = 'no_show')::int AS absent,
               count(*) FILTER (WHERE coalesce(a.late_minutes, 0) > 0)::int AS late
          FROM shift_assignments a JOIN shifts sh ON sh.id = a.shift_id
         WHERE ${c.siteCond(sql`sh.site_id`)}
           AND (a.start_at AT TIME ZONE ${tz}::text)::date = (now() AT TIME ZONE ${tz}::text)::date
           AND a.status NOT IN ('replaced', 'cancelled')`);
      const keepFrom = Date.now() - c.selfieKeepDays * 86_400_000;
      const prefix = `${tenantKey(p.tenantId)}/`;
      const now = await Promise.all(
        onDuty.rows.map(async (r) => ({
          siteId: r.site_id,
          guard: c.portal.showGuardNames ? r.full_name : null,
          clockedInAt: r.clocked_in_at,
          until: r.end_at,
          patrols: r.expected ? { done: r.done ?? 0, expected: r.expected } : null,
          photoUrl:
            // Only guards who agreed to the text that says clients may see the photo (D-093).
            c.portal.showPhotos &&
            (r.consent ?? 0) >= PHOTO_CONSENT_CLIENTS_VERSION &&
            r.selfie_key?.startsWith(prefix) &&
            new Date(r.clocked_in_at).getTime() >= keepFrom
              ? await this.storage.signedUrl(r.selfie_key, 600).catch(() => null)
              : null,
        })),
      );
      return {
        company: c.company,
        client: c.client,
        timezone: c.timezone,
        show: { guardNames: c.portal.showGuardNames, photos: c.portal.showPhotos },
        sites: sites.rows,
        onDuty: now,
        today: { ...(today.rows[0] ?? { booked: 0, absent: 0, late: 0 }), onDuty: now.length },
      };
    });
  }

  history(p: TenantPrincipal, q: z.infer<typeof RangeQuery>) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const c = await this.context(tx, p);
      const tz = c.timezone;
      const end = new Date(`${q.to}T00:00:00Z`);
      end.setUTCDate(end.getUTCDate() + 1);
      const r = await tx.execute<Record<string, unknown>>(sql`
        SELECT to_char(a.start_at AT TIME ZONE ${tz}::text, 'YYYY-MM-DD') AS date,
               si.id AS site_id, si.name AS site,
               count(*)::int AS booked,
               count(*) FILTER (WHERE a.status IN ('completed', 'late', 'on_duty'))::int AS attended,
               count(*) FILTER (WHERE a.status = 'no_show')::int AS absent,
               count(*) FILTER (WHERE coalesce(a.late_minutes, 0) > 0)::int AS late,
               coalesce(sum(ps.completed_count), 0)::int AS patrols_done,
               coalesce(sum(ps.expected_count), 0)::int AS patrols_expected
          FROM shift_assignments a
          JOIN shifts sh ON sh.id = a.shift_id
          JOIN sites si ON si.id = sh.site_id
          LEFT JOIN patrol_status ps ON ps.assignment_id = a.id
         WHERE ${c.siteCond(sql`sh.site_id`)}
           AND a.start_at >= (${q.from}::date)::timestamp AT TIME ZONE ${tz}::text
           AND a.start_at < (${end.toISOString().slice(0, 10)}::date)::timestamp AT TIME ZONE ${tz}::text
           AND a.status NOT IN ('replaced', 'cancelled')
         GROUP BY 1, 2, 3 ORDER BY 1 DESC, 3`);
      return {
        rows: r.rows.map((x) => ({
          date: x.date,
          siteId: x.site_id,
          site: x.site,
          booked: x.booked,
          attended: x.attended,
          absent: x.absent,
          late: x.late,
          patrolPercent:
            (x.patrols_expected as number) > 0
              ? Math.round(((x.patrols_done as number) * 100) / (x.patrols_expected as number))
              : null,
        })),
      };
    });
  }

  issues(p: TenantPrincipal, q: z.infer<typeof RangeQuery>) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const c = await this.context(tx, p);
      const tz = c.timezone;
      const end = new Date(`${q.to}T00:00:00Z`);
      end.setUTCDate(end.getUTCDate() + 1);
      const kinds = sql.join(
        ISSUE_KINDS.map((k) => sql`${k}`),
        sql`, `,
      );
      const r = await tx.execute<{
        id: string;
        kind: string;
        site: string;
        created_at: Date;
        status: string;
        resolved_at: Date | null;
        full_name: string | null;
        note: string | null;
      }>(sql`
        SELECT a.id, a.kind, si.name AS site, a.created_at, a.status, a.resolved_at,
               u.full_name, a.data->>'note' AS note
          FROM alerts a JOIN sites si ON si.id = a.site_id
          LEFT JOIN users u ON u.id = a.guard_id
         WHERE ${c.siteCond(sql`a.site_id`)} AND a.kind IN (${kinds})
           AND a.created_at >= (${q.from}::date)::timestamp AT TIME ZONE ${tz}::text
           AND a.created_at < (${end.toISOString().slice(0, 10)}::date)::timestamp AT TIME ZONE ${tz}::text
         ORDER BY a.created_at DESC LIMIT 500`);
      return {
        rows: r.rows.map((x) => ({
          id: x.id,
          kind: x.kind,
          site: x.site,
          at: x.created_at,
          status: x.status,
          resolvedAt: x.resolved_at,
          guard: c.portal.showGuardNames ? x.full_name : null,
          note: x.kind === "patrol_issue" ? x.note : null,
        })),
      };
    });
  }

  reportPdf(p: TenantPrincipal, date: string) {
    return this.tenantDb.run(p.tenantId, async (tx): Promise<ExportFile> => {
      const c = await this.context(tx, p);
      if (!c.clientId) throw new AppProblem("NOT_FOUND", "Your account is not linked to a client");
      const input = await buildDailyReport(tx, c.clientId, date);
      if (!input) throw new AppProblem("NOT_FOUND");
      return {
        filename: `report-${date}.pdf`,
        contentType: "application/pdf",
        body: await dailyReportPdf(input),
      };
    });
  }
}
