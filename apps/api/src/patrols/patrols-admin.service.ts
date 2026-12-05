import { Injectable } from "@nestjs/common";
import { schema, type Tx } from "@guardops/db";
import {
  type AlertView,
  maskToIssues,
  PATROL_MEDIA_KEEP_DAYS,
  type PatrolIssue,
  type PatrolIssueItem,
  PATROL_ISSUES,
  type PatrolLogView,
  type PatrolRangeQuery,
  type PatrolShiftDetail,
  type PatrolShiftRow,
  type PatrolSummaryRow,
  patrolTimeline,
  soFarPercent,
} from "@guardops/shared";
import { and, asc, desc, eq, gt, isNull, lt, sql, type SQL } from "drizzle-orm";
import type { RequestCtx, TenantPrincipal } from "../auth/principal.js";
import { AuditService } from "../audit/audit.service.js";
import { AppProblem } from "../common/problem.filter.js";
import { Storage, tenantKey } from "../storage/storage.js";
import { SiteScope } from "../tenancy/site-scope.service.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";

const ps = schema.patrolStatus;
const pl = schema.patrolLogs;
const al = schema.alerts;
const ISSUES_PAGE = 50;
const LINK_SECONDS = 900;
const EXPORT_MAX_ROWS = 20_000;

/** Spreadsheet-safe CSV cell: quoted, and a leading = + - @ is defused (formula injection). */
export function csvCell(v: string | number | null | undefined): string {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

/**
 * Patrol pages in the admin app (spec §10.6): today's shifts with their patrol %, one shift's dots and
 * ticks, completion by site / guard / day, the issues feed, CSV export and the patrol alerts.
 * Everything reads the one-row-per-shift patrol_status table (no continuous aggregate: Timescale's
 * aggregates don't support row-level security). Supervisors see only their own sites (D-026).
 */
@Injectable()
export class PatrolsAdminService {
  constructor(
    private readonly tenantDb: TenantDb,
    private readonly scope: SiteScope,
    private readonly storage: Storage,
    private readonly audit: AuditService,
  ) {}

  private shiftFilters(q: PatrolRangeQuery, ids: string[] | null): SQL | undefined {
    return and(
      lt(ps.startAt, q.to),
      gt(ps.endAt, q.from),
      q.site ? eq(ps.siteId, q.site) : undefined,
      q.guard ? eq(ps.guardId, q.guard) : undefined,
      this.scope.siteCondition(ps.siteId, ids),
    );
  }

  private shiftQuery(tx: Tx) {
    return tx
      .select({
        assignmentId: ps.assignmentId,
        guardId: ps.guardId,
        guardName: schema.users.fullName,
        siteId: ps.siteId,
        siteName: schema.sites.name,
        postName: schema.posts.name,
        startAt: ps.startAt,
        endAt: ps.endAt,
        mode: ps.mode,
        expected: ps.expectedCount,
        completed: ps.completedCount,
        onTime: ps.onTimeCount,
        late: ps.lateCount,
        missed: ps.missedCount,
        lastPatrolAt: ps.lastPatrolAt,
        // Ticks carry the trusted event time, so they sit inside the shift (±1 day for edge cases);
        // the bound lets Timescale skip the other weekly chunks.
        issues: sql<number>`(SELECT count(*)::int FROM patrol_logs l
          WHERE l.tenant_id = ${ps.tenantId} AND l.assignment_id = ${ps.assignmentId}
            AND l.issue_codes <> 0
            AND l.time BETWEEN ${ps.startAt} - interval '1 day' AND ${ps.endAt} + interval '1 day')`,
      })
      .from(ps)
      .innerJoin(schema.users, eq(schema.users.id, ps.guardId))
      .innerJoin(schema.sites, eq(schema.sites.id, ps.siteId))
      .leftJoin(schema.posts, eq(schema.posts.id, ps.postId));
  }

  private toRow(r: Awaited<ReturnType<PatrolsAdminService["shiftQuery"]>>[number]): PatrolShiftRow {
    return {
      ...r,
      startAt: r.startAt.toISOString(),
      endAt: r.endAt.toISOString(),
      lastPatrolAt: r.lastPatrolAt?.toISOString() ?? null,
      percent: soFarPercent(r.completed, r.missed),
    };
  }

  /** Shifts overlapping the range (the "Today" tab sends the day's start and end). */
  async shifts(p: TenantPrincipal, q: PatrolRangeQuery): Promise<PatrolShiftRow[]> {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const ids = await this.scope.siteIds(tx, p);
      const rows = await this.shiftQuery(tx)
        .where(this.shiftFilters(q, ids))
        .orderBy(asc(ps.startAt), asc(schema.users.fullName))
        .limit(2000);
      return rows.map((r) => this.toRow(r));
    });
  }

  /** Media is kept 90 days (D-055); no link is made for a file that has been deleted. */
  private async mediaUrl(p: TenantPrincipal, key: string | null, at: Date, now: Date) {
    if (!key?.startsWith(`${tenantKey(p.tenantId)}/`)) return null;
    if (now.getTime() - at.getTime() > PATROL_MEDIA_KEEP_DAYS * 86_400_000) return null;
    return this.storage.signedUrl(key, LINK_SECONDS).catch(() => null);
  }

  /** One shift: the timeline of dots and every tick (refused ones too), with photo / voice links. */
  async detail(p: TenantPrincipal, assignmentId: string): Promise<PatrolShiftDetail> {
    const now = new Date();
    const data = await this.tenantDb.run(p.tenantId, async (tx) => {
      const [status] = await tx.select().from(ps).where(eq(ps.assignmentId, assignmentId));
      if (!status) throw new AppProblem("NOT_FOUND");
      await this.scope.assertSite(tx, p, status.siteId);
      const [row] = await this.shiftQuery(tx).where(eq(ps.assignmentId, assignmentId));
      const logs = await tx
        .select()
        .from(pl)
        .where(
          and(
            eq(pl.assignmentId, assignmentId),
            sql`${pl.time} BETWEEN ${new Date(status.startAt.getTime() - 86_400_000)} AND ${new Date(status.endAt.getTime() + 86_400_000)}`,
          ),
        )
        .orderBy(asc(pl.time));
      return { status, row: row!, logs };
    });
    const { status, row, logs } = data;
    const timeline = patrolTimeline(
      {
        startAt: status.startAt,
        endAt: status.endAt,
        intervalMinutes: status.intervalMin,
        earlyWindowMinutes: status.earlyMin,
        graceMinutes: status.graceMin,
      },
      {
        first: status.firstSlot,
        last: status.lastSlot,
        completed: status.completedSlots,
        late: status.lateSlots,
        missed: status.missedSlots,
      },
      now,
    );
    const views: PatrolLogView[] = [];
    for (const l of logs) {
      views.push({
        id: l.id,
        time: l.time.toISOString(),
        slot: l.slot,
        status: l.status,
        decision: l.decision,
        reasons: l.reasons,
        issues: maskToIssues(l.issueCodes),
        comment: l.comment,
        distanceM: l.distanceM,
        accuracyM: l.accuracyM,
        checkpoints: l.checkpointIds?.length ?? 0,
        photoUrl: await this.mediaUrl(p, l.photoKey, l.time, now),
        voiceUrl: await this.mediaUrl(p, l.voiceKey, l.time, now),
        voiceSeconds: l.voiceSeconds,
      });
    }
    return {
      shift: this.toRow(row),
      intervalMinutes: status.intervalMin,
      earlyWindowMinutes: status.earlyMin,
      graceMinutes: status.graceMin,
      timeline: timeline.map((d) => ({ ...d, due: d.due.toISOString() })),
      logs: views,
    };
  }

  /** Completion by site, guard or day over a range (spec §10.6 reports). */
  async summary(
    p: TenantPrincipal,
    q: PatrolRangeQuery,
    by: "site" | "guard" | "day",
    tz: string,
  ): Promise<PatrolSummaryRow[]> {
    try {
      new Intl.DateTimeFormat("en", { timeZone: tz });
    } catch {
      throw new AppProblem("VALIDATION_FAILED", "Unknown time zone");
    }
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const ids = await this.scope.siteIds(tx, p);
      const key =
        by === "site"
          ? sql<string>`${ps.siteId}::text`
          : by === "guard"
            ? sql<string>`${ps.guardId}::text`
            : sql<string>`to_char(${ps.startAt} AT TIME ZONE ${tz}, 'YYYY-MM-DD')`;
      const label =
        by === "site"
          ? sql<string>`min(${schema.sites.name})`
          : by === "guard"
            ? sql<string>`min(${schema.users.fullName})`
            : sql<string>`min(${key})`;
      const rows = await tx
        .select({
          key,
          label,
          shifts: sql<number>`count(*)::int`,
          expected: sql<number>`sum(${ps.expectedCount})::int`,
          completed: sql<number>`sum(${ps.completedCount})::int`,
          late: sql<number>`sum(${ps.lateCount})::int`,
          missed: sql<number>`sum(${ps.missedCount})::int`,
        })
        .from(ps)
        .innerJoin(schema.users, eq(schema.users.id, ps.guardId))
        .innerJoin(schema.sites, eq(schema.sites.id, ps.siteId))
        .where(this.shiftFilters(q, ids))
        // By position: the day key carries the time zone as a parameter, and a repeated parameter
        // isn't the "same expression" to Postgres.
        .groupBy(sql`1`)
        .orderBy(by === "day" ? sql`1` : asc(label));
      return rows.map((r) => ({ ...r, percent: soFarPercent(r.completed, r.missed) }));
    });
  }

  /** "Issues reported" feed, newest first, 50 at a time; optionally one chip type only. */
  async issues(
    p: TenantPrincipal,
    q: PatrolRangeQuery,
    type?: PatrolIssue,
    before?: Date,
  ): Promise<{ items: PatrolIssueItem[]; nextBefore: string | null }> {
    const now = new Date();
    const rows = await this.tenantDb.run(p.tenantId, async (tx) => {
      const ids = await this.scope.siteIds(tx, p);
      const bit = type ? 1 << PATROL_ISSUES.indexOf(type) : 0;
      return tx
        .select({
          id: pl.id,
          time: pl.time,
          assignmentId: pl.assignmentId,
          guardId: pl.guardId,
          guardName: schema.users.fullName,
          siteId: pl.siteId,
          siteName: schema.sites.name,
          issueCodes: pl.issueCodes,
          comment: pl.comment,
          photoKey: pl.photoKey,
          voiceKey: pl.voiceKey,
          voiceSeconds: pl.voiceSeconds,
        })
        .from(pl)
        .innerJoin(schema.users, eq(schema.users.id, pl.guardId))
        .leftJoin(schema.sites, eq(schema.sites.id, pl.siteId))
        .where(
          and(
            sql`${pl.issueCodes} <> 0`,
            bit ? sql`(${pl.issueCodes} & ${bit}) <> 0` : undefined,
            sql`${pl.status} <> 'REFUSED'`,
            gt(pl.time, q.from),
            lt(pl.time, before && before < q.to ? before : q.to),
            q.site ? eq(pl.siteId, q.site) : undefined,
            q.guard ? eq(pl.guardId, q.guard) : undefined,
            this.scope.siteCondition(pl.siteId, ids),
          ),
        )
        .orderBy(desc(pl.time))
        .limit(ISSUES_PAGE);
    });
    const items: PatrolIssueItem[] = [];
    for (const r of rows) {
      items.push({
        id: r.id,
        time: r.time.toISOString(),
        assignmentId: r.assignmentId,
        guardId: r.guardId,
        guardName: r.guardName,
        siteId: r.siteId,
        siteName: r.siteName,
        issues: maskToIssues(r.issueCodes),
        comment: r.comment,
        photoUrl: await this.mediaUrl(p, r.photoKey, r.time, now),
        voiceUrl: await this.mediaUrl(p, r.voiceKey, r.time, now),
        voiceSeconds: r.voiceSeconds,
      });
    }
    return {
      items,
      nextBefore: rows.length === ISSUES_PAGE ? rows.at(-1)!.time.toISOString() : null,
    };
  }

  /** One line per shift, for a spreadsheet. */
  async exportCsv(p: TenantPrincipal, q: PatrolRangeQuery): Promise<string> {
    const rows = await this.tenantDb.run(p.tenantId, async (tx) => {
      const ids = await this.scope.siteIds(tx, p);
      return this.shiftQuery(tx)
        .where(this.shiftFilters(q, ids))
        .orderBy(asc(ps.startAt), asc(schema.users.fullName))
        .limit(EXPORT_MAX_ROWS);
    });
    const head = [
      "Shift start",
      "Shift end",
      "Site",
      "Post",
      "Guard",
      "Expected",
      "Done",
      "On time",
      "Late",
      "Missed",
      "Completion %",
      "Issues reported",
      "Last patrol",
    ];
    const lines = rows.map((r) => {
      const v = this.toRow(r);
      return [
        v.startAt,
        v.endAt,
        v.siteName,
        v.postName,
        v.guardName,
        v.expected,
        v.completed,
        v.onTime,
        v.late,
        v.missed,
        v.percent,
        v.issues,
        v.lastPatrolAt,
      ]
        .map(csvCell)
        .join(",");
    });
    return [head.map(csvCell).join(","), ...lines].join("\n");
  }

  /** Patrol alerts (Phase 7 adds the escalation ladder). Open ones by default. */
  async alerts(p: TenantPrincipal, open: boolean): Promise<AlertView[]> {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const ids = await this.scope.siteIds(tx, p);
      const rows = await tx
        .select({
          id: al.id,
          kind: al.kind,
          priority: al.priority,
          siteId: al.siteId,
          siteName: schema.sites.name,
          guardId: al.guardId,
          guardName: schema.users.fullName,
          assignmentId: al.assignmentId,
          data: al.data,
          createdAt: al.createdAt,
          resolvedAt: al.resolvedAt,
        })
        .from(al)
        .leftJoin(schema.sites, eq(schema.sites.id, al.siteId))
        .leftJoin(schema.users, eq(schema.users.id, al.guardId))
        .where(
          and(open ? isNull(al.resolvedAt) : undefined, this.scope.siteCondition(al.siteId, ids)),
        )
        .orderBy(desc(al.createdAt))
        .limit(200);
      return rows.map((r) => ({
        ...r,
        createdAt: r.createdAt.toISOString(),
        resolvedAt: r.resolvedAt?.toISOString() ?? null,
      }));
    });
  }

  async resolveAlert(p: TenantPrincipal, id: string, ctx: RequestCtx): Promise<{ ok: true }> {
    await this.tenantDb.run(p.tenantId, async (tx) => {
      const [a] = await tx.select().from(al).where(eq(al.id, id));
      if (!a) throw new AppProblem("NOT_FOUND");
      if (a.siteId) await this.scope.assertSite(tx, p, a.siteId);
      else if ((await this.scope.siteIds(tx, p)) !== null) throw new AppProblem("NOT_FOUND");
      if (a.resolvedAt) return;
      await tx
        .update(al)
        .set({ resolvedAt: new Date(), resolvedBy: p.userId })
        .where(and(eq(al.id, id), isNull(al.resolvedAt)));
      await this.audit.record(tx, {
        tenantId: p.tenantId,
        actor: { type: "user", id: p.userId },
        action: "alert.resolved",
        targetType: "alert",
        targetId: id,
        data: { kind: a.kind },
        ctx,
      });
    });
    return { ok: true };
  }
}
