import { Injectable } from "@nestjs/common";
import { closeAlerts, messagesUsed, monthStart, schema, type Tx } from "@guardops/db";
import {
  type AlertDetail,
  type AlertKind,
  type AlertListItem,
  type AlertListQuery,
  type AlertTimelineEntry,
  EMERGENCY_KINDS,
  type MessageUsage,
  REPLACEABLE_KINDS,
  type ReplacementCandidate,
  TenantSettings,
} from "@guardops/shared";
import { and, desc, eq, inArray, lt, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { RequestCtx, TenantPrincipal } from "../auth/principal.js";
import { AuditService } from "../audit/audit.service.js";
import { AppProblem } from "../common/problem.filter.js";
import { PushNotifier } from "../notify/push.js";
import { ScheduleService } from "../schedule/schedule.service.js";
import { SiteScope } from "../tenancy/site-scope.service.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import { LiveHub } from "../tracking/live-hub.js";

const al = schema.alerts;
const guard = alias(schema.users, "guard");
const acker = alias(schema.users, "acker");

const entry = (type: string, at: Date, extra: Record<string, unknown> = {}) => ({
  at: at.toISOString(),
  type,
  ...extra,
});
const appendTimeline = (e: Record<string, unknown>) =>
  sql`${al.timeline} || ${JSON.stringify([e])}::jsonb`;

/**
 * The Alerts page (spec §14): every alert of the company (supervisors: their sites), with its ladder
 * progress, who was told and how, acknowledge / resolve with a note, and "Send a replacement" for a
 * guard who is late or absent.
 */
@Injectable()
export class AlertsService {
  constructor(
    private readonly tenantDb: TenantDb,
    private readonly scope: SiteScope,
    private readonly audit: AuditService,
    private readonly schedule: ScheduleService,
    private readonly push: PushNotifier,
    private readonly live: LiveHub,
  ) {}

  private async settings(tx: Tx) {
    const [t] = await tx.select({ settings: schema.tenants.settings }).from(schema.tenants);
    return TenantSettings.parse(t?.settings ?? {});
  }

  private columns() {
    return {
      id: al.id,
      kind: al.kind,
      priority: al.priority,
      status: al.status,
      siteId: al.siteId,
      siteName: schema.sites.name,
      guardId: al.guardId,
      guardName: guard.fullName,
      assignmentId: al.assignmentId,
      data: al.data,
      createdAt: al.createdAt,
      acknowledgedAt: al.acknowledgedAt,
      acknowledgedByName: acker.fullName,
      resolvedAt: al.resolvedAt,
      step: al.step,
    };
  }

  private toItem(
    r: {
      createdAt: Date;
      acknowledgedAt: Date | null;
      resolvedAt: Date | null;
      step: number;
      kind: AlertKind;
    } & Omit<
      AlertListItem,
      "createdAt" | "acknowledgedAt" | "resolvedAt" | "stepsDone" | "stepsTotal"
    >,
    s: TenantSettings,
  ): AlertListItem {
    const { step, ...rest } = r;
    const total = s.alerts.ladders[r.kind]?.steps.length ?? 0;
    return {
      ...rest,
      createdAt: r.createdAt.toISOString(),
      acknowledgedAt: r.acknowledgedAt?.toISOString() ?? null,
      resolvedAt: r.resolvedAt?.toISOString() ?? null,
      stepsDone: Math.min(step, total),
      stepsTotal: total,
    };
  }

  /** Open + acknowledged by default ("active"), newest first; `before` pages back in time. */
  list(p: TenantPrincipal, q: AlertListQuery): Promise<AlertListItem[]> {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const ids = await this.scope.siteIds(tx, p);
      const status = q.status ?? (q.open === "0" ? "all" : "active");
      const rows = await tx
        .select(this.columns())
        .from(al)
        .leftJoin(schema.sites, eq(schema.sites.id, al.siteId))
        .leftJoin(guard, eq(guard.id, al.guardId))
        .leftJoin(acker, eq(acker.id, al.acknowledgedBy))
        .where(
          and(
            status === "all"
              ? undefined
              : status === "active"
                ? ne(al.status, "resolved")
                : eq(al.status, status),
            q.kind ? eq(al.kind, q.kind) : undefined,
            q.siteId ? eq(al.siteId, q.siteId) : undefined,
            q.before ? lt(al.createdAt, new Date(q.before)) : undefined,
            this.scope.siteCondition(al.siteId, ids),
          ),
        )
        .orderBy(desc(al.createdAt))
        .limit(q.limit);
      const s = await this.settings(tx);
      return rows.map((r) => this.toItem(r, s));
    });
  }

  /** Numbers for the nav badge: active alerts, and how many of them are emergencies. */
  counts(p: TenantPrincipal): Promise<{ active: number; emergency: number }> {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const ids = await this.scope.siteIds(tx, p);
      const [r] = await tx
        .select({
          active: sql<number>`count(*)::int`,
          emergency: sql<number>`count(*) FILTER (WHERE ${inArray(al.kind, [...EMERGENCY_KINDS])} AND ${al.status} = 'open')::int`,
        })
        .from(al)
        .where(and(ne(al.status, "resolved"), this.scope.siteCondition(al.siteId, ids)));
      return { active: r?.active ?? 0, emergency: r?.emergency ?? 0 };
    });
  }

  /** Loads one alert the person may see (another site's alert is "not found" for a supervisor). */
  private async load(tx: Tx, p: TenantPrincipal, id: string) {
    const [a] = await tx.select().from(al).where(eq(al.id, id));
    if (!a) throw new AppProblem("NOT_FOUND");
    if (a.siteId) await this.scope.assertSite(tx, p, a.siteId);
    else if ((await this.scope.siteIds(tx, p)) !== null) throw new AppProblem("NOT_FOUND");
    return a;
  }

  detail(p: TenantPrincipal, id: string): Promise<AlertDetail> {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      await this.load(tx, p, id);
      const [r] = await tx
        .select({ ...this.columns(), timeline: al.timeline })
        .from(al)
        .leftJoin(schema.sites, eq(schema.sites.id, al.siteId))
        .leftJoin(guard, eq(guard.id, al.guardId))
        .leftJoin(acker, eq(acker.id, al.acknowledgedBy))
        .where(eq(al.id, id));
      if (!r) throw new AppProblem("NOT_FOUND");
      const logs = await tx
        .select({
          id: schema.notificationsLog.id,
          userName: schema.users.fullName,
          channel: schema.notificationsLog.channel,
          status: schema.notificationsLog.status,
          step: schema.notificationsLog.step,
          createdAt: schema.notificationsLog.createdAt,
          error: schema.notificationsLog.error,
          skipReason: schema.notificationsLog.skipReason,
        })
        .from(schema.notificationsLog)
        .leftJoin(schema.users, eq(schema.users.id, schema.notificationsLog.userId))
        .where(eq(schema.notificationsLog.alertId, id))
        .orderBy(schema.notificationsLog.createdAt)
        .limit(300);
      const timeline = (r.timeline ?? []) as unknown as AlertTimelineEntry[];
      const byIds = [...new Set(timeline.map((e) => e.by).filter((x): x is string => !!x))];
      const names = byIds.length
        ? new Map(
            (
              await tx
                .select({ id: schema.users.id, name: schema.users.fullName })
                .from(schema.users)
                .where(inArray(schema.users.id, byIds))
            ).map((u) => [u.id, u.name]),
          )
        : new Map<string, string>();
      let shift: AlertDetail["shift"] = null;
      if (r.assignmentId) {
        const [a] = await tx
          .select({
            startAt: schema.shiftAssignments.startAt,
            endAt: schema.shiftAssignments.endAt,
          })
          .from(schema.shiftAssignments)
          .where(eq(schema.shiftAssignments.id, r.assignmentId));
        if (a) shift = { startAt: a.startAt.toISOString(), endAt: a.endAt.toISOString() };
      }
      const { timeline: _t, ...row } = r;
      return {
        ...this.toItem(row, await this.settings(tx)),
        timeline: timeline.map((e) => ({ ...e, byName: e.by ? (names.get(e.by) ?? null) : null })),
        notifications: logs.map((l) => ({
          id: l.id,
          userName: l.userName,
          channel: l.channel,
          status: l.status,
          step: l.step,
          createdAt: l.createdAt.toISOString(),
          error: l.error ?? l.skipReason,
        })),
        shift,
      };
    });
  }

  /**
   * "I'm on it": the ladder stops (nobody else is woken up). For an SOS the guard's app shows
   * "Help is coming — {name} saw your SOS".
   */
  async acknowledge(p: TenantPrincipal, id: string, ctx: RequestCtx): Promise<{ ok: true }> {
    const done = await this.tenantDb.run(p.tenantId, async (tx) => {
      const a = await this.load(tx, p, id);
      if (a.status !== "open") return null;
      const now = new Date();
      await tx
        .update(al)
        .set({
          status: "acknowledged",
          acknowledgedAt: now,
          acknowledgedBy: p.userId,
          nextStepAt: null,
          timeline: appendTimeline(entry("acknowledged", now, { by: p.userId })),
        })
        .where(and(eq(al.id, id), eq(al.status, "open")));
      await this.audit.record(tx, {
        tenantId: p.tenantId,
        actor: { type: "user", id: p.userId },
        action: "alert.acknowledged",
        targetType: "alert",
        targetId: id,
        data: { kind: a.kind },
        ctx,
      });
      if (a.kind === "sos" && a.guardId) {
        const [me] = await tx
          .select({ name: schema.users.fullName })
          .from(schema.users)
          .where(eq(schema.users.id, p.userId));
        await this.push.send({
          tenantId: p.tenantId,
          userIds: [a.guardId],
          kind: "sos_seen",
          data: { name: me?.name ?? "" },
        });
      }
      return a;
    });
    if (done) this.live.emitAlerts(p.tenantId, id, done.siteId);
    return { ok: true };
  }

  async resolve(
    p: TenantPrincipal,
    id: string,
    note: string | undefined,
    ctx: RequestCtx,
  ): Promise<{ ok: true }> {
    const done = await this.tenantDb.run(p.tenantId, async (tx) => {
      const a = await this.load(tx, p, id);
      if (a.status === "resolved") return null;
      const now = new Date();
      await tx
        .update(al)
        .set({
          status: "resolved",
          resolvedAt: now,
          resolvedBy: p.userId,
          resolveNote: note || null,
          nextStepAt: null,
          ...(a.status === "open" && { acknowledgedAt: now, acknowledgedBy: p.userId }),
          timeline: appendTimeline(entry("resolved", now, { by: p.userId, note: note || null })),
        })
        .where(and(eq(al.id, id), ne(al.status, "resolved")));
      await this.audit.record(tx, {
        tenantId: p.tenantId,
        actor: { type: "user", id: p.userId },
        action: "alert.resolved",
        targetType: "alert",
        targetId: id,
        data: { kind: a.kind, note: note || null },
        ctx,
      });
      return a;
    });
    if (done) this.live.emitAlerts(p.tenantId, id, done.siteId);
    return { ok: true };
  }

  private async replaceable(tx: Tx, p: TenantPrincipal, id: string) {
    const a = await this.load(tx, p, id);
    if (!REPLACEABLE_KINDS.has(a.kind) || !a.assignmentId)
      throw new AppProblem("CONFLICT", "Only a late or absent guard can be replaced");
    if (a.status === "resolved") throw new AppProblem("CONFLICT", "This alert is already closed");
    const [b] = await tx
      .select({
        shiftId: schema.shiftAssignments.shiftId,
        guardId: schema.shiftAssignments.guardId,
      })
      .from(schema.shiftAssignments)
      .where(eq(schema.shiftAssignments.id, a.assignmentId));
    if (!b) throw new AppProblem("NOT_FOUND");
    const [s] = await tx.select().from(schema.shifts).where(eq(schema.shifts.id, b.shiftId));
    if (!s) throw new AppProblem("NOT_FOUND");
    return { alert: a, assignmentId: a.assignmentId, shift: s, oldGuardId: b.guardId };
  }

  /** Who could go instead: no clash, enough rest, not too many hours; nearest first. */
  replacements(p: TenantPrincipal, id: string): Promise<ReplacementCandidate[]> {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const r = await this.replaceable(tx, p, id);
      const now = new Date();
      const from = new Date(Math.max(r.shift.startAt.getTime(), now.getTime()));
      return this.schedule.candidatesInTx(tx, { ...r.shift, startAt: from }, [r.oldGuardId]);
    });
  }

  /** Books the chosen guard, marks the missing guard's booking replaced, and closes the alert. */
  async replace(
    p: TenantPrincipal,
    id: string,
    guardId: string,
    ctx: RequestCtx,
  ): Promise<{ assignmentId: string }> {
    const out = await this.tenantDb.run(p.tenantId, async (tx) => {
      const r = await this.replaceable(tx, p, id);
      const done = await this.schedule.replaceInTx(tx, p, r.assignmentId, guardId, ctx);
      const now = new Date();
      await tx
        .update(al)
        .set({
          timeline: appendTimeline(
            entry("replaced", now, { by: p.userId, note: done.assignmentId }),
          ),
          data: sql`${al.data} || ${JSON.stringify({ replacedBy: guardId, replacementAssignmentId: done.assignmentId })}::jsonb`,
        })
        .where(eq(al.id, id));
      await closeAlerts(
        tx,
        { assignmentId: r.assignmentId, kinds: ["late", "absent"] },
        now,
        "replaced",
      );
      await this.audit.record(tx, {
        tenantId: p.tenantId,
        actor: { type: "user", id: p.userId },
        action: "alert.replacement_sent",
        targetType: "alert",
        targetId: id,
        data: { guardId, assignmentId: done.assignmentId },
        ctx,
      });
      return { assignmentId: done.assignmentId, siteId: r.alert.siteId };
    });
    this.live.emitAlerts(p.tenantId, id, out.siteId);
    return { assignmentId: out.assignmentId };
  }

  /** WhatsApp + SMS used this month against the company's allowance (spec §14 quotas). */
  usage(p: TenantPrincipal): Promise<MessageUsage> {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const now = new Date();
      const [t] = await tx.select({ cap: schema.tenants.messageQuotaMonthly }).from(schema.tenants);
      return {
        month: monthStart(now).toISOString().slice(0, 7),
        used: await messagesUsed(tx, now),
        cap: t?.cap ?? 0,
      };
    });
  }
}
