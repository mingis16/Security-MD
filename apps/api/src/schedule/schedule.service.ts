import { Injectable } from "@nestjs/common";
import { generateRoster, newId, schema, type Tx } from "@guardops/db";
import {
  addDays,
  can,
  checkConflicts,
  type Conflict,
  localDateOf,
  rankReplacements,
  type ReplacementCandidate,
  ROSTER_HORIZON_DAYS,
  type RosterTemplateInput,
  type ShiftInput,
  soFarPercent,
  TenantSettings,
  zonedToUtc,
} from "@guardops/shared";
import {
  and,
  asc,
  eq,
  gt,
  gte,
  ilike,
  inArray,
  isNull,
  lt,
  ne,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { AuditService } from "../audit/audit.service.js";
import type { RequestCtx, TenantPrincipal } from "../auth/principal.js";
import { AppProblem } from "../common/problem.filter.js";
import { escapeLike, fieldError, pgError } from "../common/validation.js";
import { PushNotifier } from "../notify/push.js";
import { SiteScope } from "../tenancy/site-scope.service.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";

const sh = schema.shifts;
const asg = schema.shiftAssignments;
const tpl = schema.rosterTemplates;
const INACTIVE = ["cancelled", "replaced"] as const;
const DAY = 86_400_000;

/** Thrown when an assignment can't happen; the admin app shows each conflict in plain words. */
export class ConflictProblem extends AppProblem {
  constructor(readonly conflicts: Conflict[]) {
    super(
      "CONFLICT",
      conflicts[0]?.message,
      conflicts.map((c) => ({
        path: "guardId",
        messageKey: `schedule.conflict.${c.code}`,
        message: c.message,
      })),
    );
  }
}

export type AssignOutcome =
  | { status: "needs_confirmation"; warnings: Conflict[] }
  | {
      status: "assigned";
      assignmentId: string;
      isSecondShift: boolean;
      needsApproval: boolean;
      warnings: Conflict[];
    };

function templateView(t: typeof tpl.$inferSelect) {
  return {
    id: t.id,
    siteId: t.siteId,
    postId: t.postId,
    name: t.name,
    startTime: t.startTime.slice(0, 5),
    durationMinutes: t.durationMinutes,
    requiredGuards: t.requiredGuards,
    rule: t.rule,
    activeFrom: t.activeFrom,
    activeUntil: t.activeUntil,
    guardIds: t.guardIds,
    generatedUntil: t.generatedUntil,
  };
}

/**
 * Scheduling (spec §12.2 Schedule): shift patterns that fill the next 4 weeks, a week grid per site,
 * drag-and-drop assignment with plain-words conflict checks, second shifts and open shifts.
 */
@Injectable()
export class ScheduleService {
  constructor(
    private readonly tenantDb: TenantDb,
    private readonly audit: AuditService,
    private readonly scope: SiteScope,
    private readonly push: PushNotifier,
  ) {}

  private record(
    tx: Tx,
    p: TenantPrincipal,
    ctx: RequestCtx,
    action: string,
    targetType: string,
    targetId: string,
    data: Record<string, unknown> = {},
  ) {
    return this.audit.record(tx, {
      tenantId: p.tenantId,
      actor: { type: "user", id: p.userId },
      action,
      targetType,
      targetId,
      data,
      ctx,
    });
  }

  private async rules(tx: Tx) {
    const [t] = await tx.select({ settings: schema.tenants.settings }).from(schema.tenants);
    return TenantSettings.parse(t?.settings ?? {}).shiftRules;
  }

  private async site(tx: Tx, p: TenantPrincipal, siteId: string) {
    await this.scope.assertSite(tx, p, siteId);
    const [site] = await tx
      .select({ id: schema.sites.id, name: schema.sites.name, timezone: schema.sites.timezone })
      .from(schema.sites)
      .where(and(eq(schema.sites.id, siteId), isNull(schema.sites.deletedAt)));
    if (!site) throw new AppProblem("NOT_FOUND");
    return site;
  }

  private async checkPost(tx: Tx, siteId: string, postId: string | null | undefined) {
    if (!postId) return;
    const [post] = await tx
      .select({ siteId: schema.posts.siteId })
      .from(schema.posts)
      .where(and(eq(schema.posts.id, postId), isNull(schema.posts.deletedAt)));
    if (!post || post.siteId !== siteId) throw fieldError(["postId"], "Pick a post at this site");
  }

  private async checkGuards(tx: Tx, guardIds: string[]) {
    if (guardIds.length === 0) return;
    const found = await tx
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(
        and(
          inArray(schema.users.id, guardIds),
          eq(schema.users.role, "GUARD"),
          isNull(schema.users.deletedAt),
        ),
      );
    if (found.length !== new Set(guardIds).size)
      throw fieldError(["guardIds"], "Pick guards from the list");
  }

  // ── shift patterns ───────────────────────────────────────────────────────────────────────────

  listTemplates(p: TenantPrincipal, siteId?: string) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const ids = await this.scope.siteIds(tx, p);
      const where: (SQL | undefined)[] = [
        isNull(tpl.deletedAt),
        this.scope.siteCondition(tpl.siteId, ids),
      ];
      if (siteId) where.push(eq(tpl.siteId, siteId));
      const rows = await tx
        .select({ t: tpl, siteName: schema.sites.name })
        .from(tpl)
        .innerJoin(schema.sites, eq(schema.sites.id, tpl.siteId))
        .where(and(...where, isNull(schema.sites.deletedAt)))
        .orderBy(asc(schema.sites.name), asc(tpl.startTime));
      return rows.map((r) => ({ ...templateView(r.t), siteName: r.siteName }));
    });
  }

  private async generate(
    tx: Tx,
    p: TenantPrincipal,
    templateId: string,
    timezone: string,
    weeks = ROSTER_HORIZON_DAYS / 7,
  ) {
    const today = localDateOf(new Date(), timezone);
    return generateRoster(tx, {
      tenantId: p.tenantId,
      templateId,
      from: today,
      to: addDays(today, weeks * 7),
      rules: await this.rules(tx),
      actorId: p.userId,
    });
  }

  createTemplate(p: TenantPrincipal, input: RosterTemplateInput, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const site = await this.site(tx, p, input.siteId);
      await this.checkPost(tx, input.siteId, input.postId);
      await this.checkGuards(tx, input.guardIds);
      const id = newId();
      await tx.insert(tpl).values({
        id,
        tenantId: p.tenantId,
        siteId: input.siteId,
        postId: input.postId ?? null,
        name: input.name,
        startTime: input.startTime,
        durationMinutes: input.durationMinutes,
        requiredGuards: input.requiredGuards,
        rule: input.rule,
        activeFrom: input.activeFrom,
        activeUntil: input.activeUntil ?? null,
        guardIds: [...new Set(input.guardIds)],
        createdBy: p.userId,
      });
      const result = await this.generate(tx, p, id, site.timezone);
      await this.record(tx, p, ctx, "roster.template_created", "roster_template", id, {
        name: input.name,
        siteId: input.siteId,
        rule: input.rule,
        ...result,
        skipped: result.skipped.length,
      });
      return { id, ...result };
    });
  }

  updateTemplate(p: TenantPrincipal, id: string, input: RosterTemplateInput, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const [before] = await tx
        .select()
        .from(tpl)
        .where(and(eq(tpl.id, id), isNull(tpl.deletedAt)));
      if (!before) throw new AppProblem("NOT_FOUND");
      await this.scope.assertSite(tx, p, before.siteId);
      if (input.siteId !== before.siteId)
        throw fieldError(["siteId"], "A pattern can't move to another site. Make a new one");
      const site = await this.site(tx, p, input.siteId);
      await this.checkPost(tx, input.siteId, input.postId);
      await this.checkGuards(tx, input.guardIds);
      const guardIds = [...new Set(input.guardIds)];
      await tx
        .update(tpl)
        .set({
          postId: input.postId ?? null,
          name: input.name,
          startTime: input.startTime,
          durationMinutes: input.durationMinutes,
          requiredGuards: input.requiredGuards,
          rule: input.rule,
          activeFrom: input.activeFrom,
          activeUntil: input.activeUntil ?? null,
          guardIds,
        })
        .where(eq(tpl.id, id));
      // Guards taken off the pattern come off its future shifts.
      const removed = before.guardIds.filter((g) => !guardIds.includes(g));
      if (removed.length > 0) {
        const future = tx
          .select({ id: sh.id })
          .from(sh)
          .where(and(eq(sh.templateId, id), gt(sh.startAt, new Date())));
        await tx
          .update(asg)
          .set({ status: "cancelled" })
          .where(
            and(
              inArray(asg.shiftId, future),
              inArray(asg.guardId, removed),
              eq(asg.source, "template"),
              notInArray(asg.status, [...INACTIVE]),
            ),
          );
      }
      const result = await this.generate(tx, p, id, site.timezone);
      await this.record(tx, p, ctx, "roster.template_updated", "roster_template", id, {
        name: input.name,
        rule: input.rule,
        guardsRemoved: removed.length,
        ...result,
        skipped: result.skipped.length,
      });
      return { id, ...result };
    });
  }

  removeTemplate(p: TenantPrincipal, id: string, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const [t] = await tx
        .select()
        .from(tpl)
        .where(and(eq(tpl.id, id), isNull(tpl.deletedAt)));
      if (!t) throw new AppProblem("NOT_FOUND");
      await this.scope.assertSite(tx, p, t.siteId);
      await tx.update(tpl).set({ deletedAt: new Date() }).where(eq(tpl.id, id));
      const cancelled = await tx
        .update(sh)
        .set({ status: "cancelled", cancelReason: "pattern_removed" })
        .where(and(eq(sh.templateId, id), eq(sh.status, "scheduled"), gt(sh.startAt, new Date())))
        .returning({ id: sh.id });
      if (cancelled.length > 0) {
        await tx
          .update(asg)
          .set({ status: "cancelled" })
          .where(
            and(
              inArray(
                asg.shiftId,
                cancelled.map((c) => c.id),
              ),
              notInArray(asg.status, [...INACTIVE]),
            ),
          );
      }
      await this.record(tx, p, ctx, "roster.template_removed", "roster_template", id, {
        name: t.name,
        cancelledShifts: cancelled.length,
      });
      return { cancelledShifts: cancelled.length };
    });
  }

  /** Fill more weeks now (the worker also tops up every pattern each night). */
  regenerate(p: TenantPrincipal, id: string, weeks: number, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const [t] = await tx
        .select()
        .from(tpl)
        .where(and(eq(tpl.id, id), isNull(tpl.deletedAt)));
      if (!t) throw new AppProblem("NOT_FOUND");
      const site = await this.site(tx, p, t.siteId);
      const result = await this.generate(tx, p, id, site.timezone, weeks);
      await this.record(tx, p, ctx, "roster.generated", "roster_template", id, {
        weeks,
        ...result,
        skipped: result.skipped.length,
      });
      return result;
    });
  }

  // ── week grid ────────────────────────────────────────────────────────────────────────────────

  week(p: TenantPrincipal, siteId: string, start: string) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const site = await this.site(tx, p, siteId);
      const from = zonedToUtc(start, "00:00", site.timezone);
      const to = zonedToUtc(addDays(start, 7), "00:00", site.timezone);
      const posts = await tx
        .select({ id: schema.posts.id, name: schema.posts.name })
        .from(schema.posts)
        .where(and(eq(schema.posts.siteId, siteId), isNull(schema.posts.deletedAt)))
        .orderBy(asc(schema.posts.sortOrder), asc(schema.posts.name));
      const shifts = await tx
        .select()
        .from(sh)
        .where(
          and(
            eq(sh.siteId, siteId),
            eq(sh.status, "scheduled"),
            gte(sh.startAt, from),
            lt(sh.startAt, to),
          ),
        )
        .orderBy(asc(sh.startAt))
        .limit(2000);
      const assignments = shifts.length
        ? await tx
            .select({
              id: asg.id,
              shiftId: asg.shiftId,
              guardId: asg.guardId,
              guardName: schema.users.fullName,
              badgeNumber: schema.users.badgeNumber,
              status: asg.status,
              lateMinutes: asg.lateMinutes,
              source: asg.source,
              isSecondary: asg.isSecondary,
              needsApproval: asg.needsApproval,
              approvedAt: asg.approvedAt,
              patrolDone: schema.patrolStatus.completedCount,
              patrolMissed: schema.patrolStatus.missedCount,
            })
            .from(asg)
            .innerJoin(schema.users, eq(schema.users.id, asg.guardId))
            .leftJoin(schema.patrolStatus, eq(schema.patrolStatus.assignmentId, asg.id))
            .where(
              and(
                inArray(
                  asg.shiftId,
                  shifts.map((s) => s.id),
                ),
                notInArray(asg.status, [...INACTIVE]),
              ),
            )
        : [];
      const templates = await tx
        .select({ id: tpl.id, name: tpl.name })
        .from(tpl)
        .where(and(eq(tpl.siteId, siteId), isNull(tpl.deletedAt)));
      return {
        site,
        start,
        days: Array.from({ length: 7 }, (_, i) => addDays(start, i)),
        posts,
        templates,
        shifts: shifts.map((s) => {
          // Patrol % so far on each booking (Phase 7): done ÷ (done + missed); null before any round closed.
          const mine = assignments
            .filter((a) => a.shiftId === s.id)
            .map(({ patrolDone, patrolMissed, ...a }) => ({
              ...a,
              patrolPercent:
                patrolDone === null ? null : soFarPercent(patrolDone, patrolMissed ?? 0),
            }));
          return {
            id: s.id,
            postId: s.postId,
            templateId: s.templateId,
            date: localDateOf(s.startAt, site.timezone),
            startAt: s.startAt,
            endAt: s.endAt,
            requiredGuards: s.requiredGuards,
            isOpen: s.isOpen,
            notes: s.notes,
            filled: mine.length,
            assignments: mine,
          };
        }),
      };
    });
  }

  /** Guards for the side panel: this site's guards first, then everyone matching the search. */
  guards(p: TenantPrincipal, siteId: string, q: string | undefined, start: string) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const site = await this.site(tx, p, siteId);
      const ids = await this.scope.siteIds(tx, p);
      const u = schema.users;
      const where: (SQL | undefined)[] = [
        eq(u.role, "GUARD"),
        eq(u.status, "active"),
        isNull(u.deletedAt),
        this.scope.staffCondition(ids),
      ];
      if (q) {
        const like = `%${escapeLike(q)}%`;
        where.push(or(ilike(u.fullName, like), ilike(u.badgeNumber, like)));
      }
      const from = zonedToUtc(start, "00:00", site.timezone);
      const to = zonedToUtc(addDays(start, 7), "00:00", site.timezone);
      return tx
        .select({
          id: u.id,
          fullName: u.fullName,
          badgeNumber: u.badgeNumber,
          homeSiteId: u.homeSiteId,
          hoursThisWeek: sql<number>`COALESCE((SELECT round(sum(extract(epoch from (a.end_at - a.start_at))) / 3600)::int
              FROM shift_assignments a WHERE a.guard_id = ${u.id} AND a.status NOT IN ('cancelled', 'replaced')
              AND a.start_at >= ${from} AND a.start_at < ${to}), 0)`,
        })
        .from(u)
        .where(and(...where))
        .orderBy(sql`(${u.homeSiteId} = ${siteId}) DESC NULLS LAST`, asc(u.fullName))
        .limit(q ? 50 : 200);
    });
  }

  // ── single shifts ────────────────────────────────────────────────────────────────────────────

  createShift(p: TenantPrincipal, input: ShiftInput, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const site = await this.site(tx, p, input.siteId);
      await this.checkPost(tx, input.siteId, input.postId);
      const startAt = zonedToUtc(input.date, input.startTime, site.timezone);
      const endAt = new Date(startAt.getTime() + input.durationMinutes * 60_000);
      const id = newId();
      await tx.insert(sh).values({
        id,
        tenantId: p.tenantId,
        siteId: input.siteId,
        postId: input.postId ?? null,
        startAt,
        endAt,
        requiredGuards: input.requiredGuards,
        isOpen: input.isOpen,
        notes: input.notes ?? null,
        createdBy: p.userId,
      });
      await this.record(tx, p, ctx, "shift.created", "shift", id, {
        siteId: input.siteId,
        startAt: startAt.toISOString(),
        endAt: endAt.toISOString(),
        isOpen: input.isOpen,
      });
      if (input.isOpen) await this.announceOpen(tx, p.tenantId, id);
      return { id, startAt, endAt };
    });
  }

  private async loadShift(tx: Tx, p: TenantPrincipal, id: string, lock = false) {
    const q = tx.select().from(sh).where(eq(sh.id, id));
    const [s] = lock ? await q.for("update") : await q;
    if (!s || s.status !== "scheduled") throw new AppProblem("NOT_FOUND");
    await this.scope.assertSite(tx, p, s.siteId);
    return s;
  }

  updateShift(
    p: TenantPrincipal,
    id: string,
    input: { requiredGuards?: number; isOpen?: boolean; notes?: string | null },
    ctx: RequestCtx,
  ) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const s = await this.loadShift(tx, p, id);
      await tx
        .update(sh)
        .set({
          ...(input.requiredGuards !== undefined && { requiredGuards: input.requiredGuards }),
          ...(input.isOpen !== undefined && { isOpen: input.isOpen }),
          ...(input.notes !== undefined && { notes: input.notes }),
        })
        .where(eq(sh.id, id));
      await this.record(tx, p, ctx, "shift.updated", "shift", id, input);
      if (input.isOpen && !s.isOpen) await this.announceOpen(tx, p.tenantId, id);
      return { id };
    });
  }

  cancelShift(p: TenantPrincipal, id: string, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const s = await this.loadShift(tx, p, id);
      await tx.update(sh).set({ status: "cancelled", cancelReason: "manual" }).where(eq(sh.id, id));
      const gone = await tx
        .update(asg)
        .set({ status: "cancelled" })
        .where(and(eq(asg.shiftId, id), notInArray(asg.status, [...INACTIVE])))
        .returning({ guardId: asg.guardId });
      await this.record(tx, p, ctx, "shift.cancelled", "shift", id, {
        startAt: s.startAt.toISOString(),
        guards: gone.length,
      });
      if (gone.length) {
        await this.push.send({
          tenantId: p.tenantId,
          userIds: gone.map((g) => g.guardId),
          kind: "shift_removed",
          data: { shiftId: id },
        });
      }
    });
  }

  // ── assignments ──────────────────────────────────────────────────────────────────────────────

  private async guardShifts(
    tx: Tx,
    guardId: string,
    around: { startAt: Date; endAt: Date },
    excludeAssignment?: string,
  ) {
    const where: SQL[] = [
      eq(asg.guardId, guardId),
      notInArray(asg.status, [...INACTIVE]),
      gt(asg.endAt, new Date(around.startAt.getTime() - 2 * DAY)),
      lt(asg.startAt, new Date(around.endAt.getTime() + 2 * DAY)),
    ];
    if (excludeAssignment) where.push(ne(asg.id, excludeAssignment));
    return tx
      .select({ startAt: asg.startAt, endAt: asg.endAt })
      .from(asg)
      .where(and(...where));
  }

  private async assignInTx(
    tx: Tx,
    p: TenantPrincipal,
    s: typeof sh.$inferSelect,
    guardId: string,
    opts: {
      confirm: boolean;
      source: "manual" | "open_shift";
      excludeAssignment?: string;
      overtime?: boolean;
      allowWarnings: boolean;
    },
  ): Promise<AssignOutcome> {
    const [g] = await tx
      .select({
        status: schema.users.status,
        role: schema.users.role,
        deletedAt: schema.users.deletedAt,
      })
      .from(schema.users)
      .where(eq(schema.users.id, guardId));
    if (!g || g.role !== "GUARD" || g.deletedAt)
      throw fieldError(["guardId"], "Pick a guard from the list");
    if (g.status !== "active") {
      throw new ConflictProblem([
        { code: "GUARD_SWITCHED_OFF", message: "This guard is switched off" },
      ]);
    }
    const [{ n }] = (await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(asg)
      .where(
        and(
          eq(asg.shiftId, s.id),
          notInArray(asg.status, [...INACTIVE]),
          ...(opts.excludeAssignment ? [ne(asg.id, opts.excludeAssignment)] : []),
        ),
      )) as [{ n: number }];
    if (n >= s.requiredGuards)
      throw new AppProblem("CONFLICT", "This shift already has enough guards");

    const existing = await this.guardShifts(tx, guardId, s, opts.excludeAssignment);
    const check = checkConflicts(s, existing, await this.rules(tx));
    if (check.blocks.length > 0) throw new ConflictProblem(check.blocks);
    const confirmable = check.warnings.filter((w) => w.code !== "SECOND_SHIFT_NEEDS_APPROVAL");
    if (confirmable.length > 0 && !opts.allowWarnings) throw new ConflictProblem(confirmable);
    if (check.warnings.length > 0 && !opts.confirm)
      return { status: "needs_confirmation", warnings: check.warnings };

    const id = newId();
    try {
      await tx.transaction((sp) =>
        sp.insert(asg).values({
          id,
          tenantId: p.tenantId,
          shiftId: s.id,
          guardId,
          startAt: s.startAt,
          endAt: s.endAt,
          source: opts.source,
          isSecondary: check.isSecondShift,
          isOvertime: opts.overtime ?? check.isSecondShift,
          needsApproval: check.needsApproval,
          createdBy: p.userId,
        }),
      );
    } catch (err) {
      const e = pgError(err);
      if (e.constraint === "shift_assignments_no_overlap") {
        throw new ConflictProblem([
          { code: "OVERLAP", message: "This guard already works at this time" },
        ]);
      }
      if (e.constraint === "shift_assignments_one_per_shift") {
        throw new AppProblem("CONFLICT", "This guard is already on this shift");
      }
      throw err;
    }
    return {
      status: "assigned",
      assignmentId: id,
      isSecondShift: check.isSecondShift,
      needsApproval: check.needsApproval,
      warnings: check.warnings,
    };
  }

  assign(p: TenantPrincipal, shiftId: string, guardId: string, confirm: boolean, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const s = await this.loadShift(tx, p, shiftId, true);
      const out = await this.assignInTx(tx, p, s, guardId, {
        confirm,
        source: "manual",
        allowWarnings: true,
      });
      if (out.status === "assigned") {
        await this.record(tx, p, ctx, "shift.guard_assigned", "shift", shiftId, {
          guardId,
          assignmentId: out.assignmentId,
          secondShift: out.isSecondShift,
          needsApproval: out.needsApproval,
          warningsAccepted: out.warnings.map((w) => w.code),
        });
        await this.push.send({
          tenantId: p.tenantId,
          userIds: [guardId],
          kind: "shift_added",
          data: { shiftId },
        });
      }
      return out;
    });
  }

  private async loadAssignment(tx: Tx, p: TenantPrincipal, id: string) {
    const [a] = await tx.select().from(asg).where(eq(asg.id, id));
    if (!a || INACTIVE.includes(a.status as (typeof INACTIVE)[number]))
      throw new AppProblem("NOT_FOUND");
    const [s] = await tx.select().from(sh).where(eq(sh.id, a.shiftId));
    await this.scope.assertSite(tx, p, s!.siteId);
    return { a, s: s! };
  }

  unassign(p: TenantPrincipal, id: string, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const { a } = await this.loadAssignment(tx, p, id);
      if (a.status === "on_duty" || a.status === "completed") {
        throw new AppProblem("CONFLICT", "This guard has already started this shift");
      }
      await tx.update(asg).set({ status: "cancelled" }).where(eq(asg.id, id));
      await this.record(tx, p, ctx, "shift.guard_removed", "shift", a.shiftId, {
        guardId: a.guardId,
        assignmentId: id,
      });
      await this.push.send({
        tenantId: p.tenantId,
        userIds: [a.guardId],
        kind: "shift_removed",
        data: { shiftId: a.shiftId },
      });
    });
  }

  /** Drag a guard from one shift to another. */
  move(
    p: TenantPrincipal,
    id: string,
    toShiftId: string,
    confirm: boolean,
    ctx: RequestCtx,
  ): Promise<AssignOutcome> {
    return this.tenantDb
      .run(p.tenantId, async (tx) => {
        const { a } = await this.loadAssignment(tx, p, id);
        if (a.shiftId === toShiftId) {
          return {
            status: "assigned",
            assignmentId: id,
            isSecondShift: a.isSecondary,
            needsApproval: a.needsApproval,
            warnings: [],
          } as AssignOutcome;
        }
        if (a.status === "on_duty" || a.status === "completed")
          throw new AppProblem("CONFLICT", "This guard has already started this shift");
        const target = await this.loadShift(tx, p, toShiftId, true);
        // Free the old booking first (the database refuses two overlapping bookings even for a moment).
        // If anything below fails or needs confirming, the whole transaction rolls back.
        await tx.update(asg).set({ status: "cancelled" }).where(eq(asg.id, id));
        const out = await this.assignInTx(tx, p, target, a.guardId, {
          confirm,
          source: "manual",
          allowWarnings: true,
        });
        if (out.status === "needs_confirmation") throw new NeedsConfirmation(out.warnings);
        await this.record(tx, p, ctx, "shift.guard_moved", "shift", toShiftId, {
          guardId: a.guardId,
          fromShiftId: a.shiftId,
        });
        await this.push.send({
          tenantId: p.tenantId,
          userIds: [a.guardId],
          kind: "shift_changed",
          data: { shiftId: toShiftId },
        });
        return out;
      })
      .catch((err: unknown) => {
        if (err instanceof NeedsConfirmation)
          return { status: "needs_confirmation" as const, warnings: err.warnings };
        throw err;
      });
  }

  /**
   * "+ Add second shift" (spec §12.2): the same guard works straight after this shift. Uses the next
   * shift at the same post if one starts exactly then; otherwise makes one.
   */
  secondShift(
    p: TenantPrincipal,
    id: string,
    durationMinutes: number | undefined,
    confirm: boolean,
    ctx: RequestCtx,
  ) {
    return this.tenantDb
      .run(p.tenantId, async (tx) => {
        const { a, s } = await this.loadAssignment(tx, p, id);
        const duration =
          durationMinutes ?? Math.round((s.endAt.getTime() - s.startAt.getTime()) / 60_000);
        const endAt = new Date(s.endAt.getTime() + duration * 60_000);
        const [next] = await tx
          .select()
          .from(sh)
          .where(
            and(
              eq(sh.siteId, s.siteId),
              s.postId ? eq(sh.postId, s.postId) : isNull(sh.postId),
              eq(sh.startAt, s.endAt),
              eq(sh.status, "scheduled"),
            ),
          )
          .for("update");
        let target = next;
        let created = false;
        if (!target) {
          const newShiftId = newId();
          [target] = await tx
            .insert(sh)
            .values({
              id: newShiftId,
              tenantId: p.tenantId,
              siteId: s.siteId,
              postId: s.postId,
              startAt: s.endAt,
              endAt,
              requiredGuards: 1,
              notes: "Second shift",
              createdBy: p.userId,
            })
            .returning();
          created = true;
        }
        const out = await this.assignInTx(tx, p, target!, a.guardId, {
          confirm,
          source: "manual",
          overtime: true,
          allowWarnings: true,
        });
        if (out.status === "needs_confirmation") {
          // Nothing is saved until they confirm (the new shift goes with the rolled-back transaction).
          throw new NeedsConfirmation(out.warnings);
        }
        await this.record(tx, p, ctx, "shift.second_shift_added", "shift", target!.id, {
          guardId: a.guardId,
          afterShiftId: s.id,
          createdShift: created,
          needsApproval: out.needsApproval,
        });
        await this.push.send({
          tenantId: p.tenantId,
          userIds: [a.guardId],
          kind: "shift_added",
          data: { shiftId: target!.id },
        });
        return { ...out, shiftId: target!.id };
      })
      .catch((err: unknown) => {
        if (err instanceof NeedsConfirmation)
          return { status: "needs_confirmation" as const, warnings: err.warnings };
        throw err;
      });
  }

  /** Approve a second shift (policy "needs approval"). Supervisors may approve at their sites. */
  approve(p: TenantPrincipal, id: string, ctx: RequestCtx) {
    if (!can(p.role, "schedule.write") && !can(p.role, "attendance.review"))
      throw new AppProblem("FORBIDDEN");
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const { a } = await this.loadAssignment(tx, p, id);
      if (!a.needsApproval || a.approvedAt) return { ok: true };
      await tx
        .update(asg)
        .set({ approvedAt: new Date(), approvedBy: p.userId })
        .where(eq(asg.id, id));
      await this.record(tx, p, ctx, "shift.second_shift_approved", "shift", a.shiftId, {
        guardId: a.guardId,
        assignmentId: id,
      });
      return { ok: true };
    });
  }

  // ── open shifts + the guard's own shifts (used by the guard app from Phase 3) ────────────────

  /** Phase 7: the guards who could take it (no clash, enough rest, not too many hours) hear first. */
  private async announceOpen(tx: Tx, tenantId: string, shiftId: string) {
    const [s] = await tx.select().from(sh).where(eq(sh.id, shiftId));
    if (!s) return;
    const best = await this.candidatesInTx(tx, s, [], 50);
    await this.push.send({
      tenantId,
      userIds: best.map((c) => c.guardId),
      kind: "open_shift",
      data: { shiftId },
    });
  }

  /**
   * Guards who could cover `s` (spec §12.2 "Send a replacement"; also open-shift pushes): active,
   * not already on it, no clash, and no rest or hours problem. Nearest home site first; among close
   * ones, the guard who worked less this week.
   */
  async candidatesInTx(
    tx: Tx,
    s: { id: string; siteId: string; startAt: Date; endAt: Date },
    exclude: string[],
    limit = 20,
  ): Promise<ReplacementCandidate[]> {
    const rules = await this.rules(tx);
    const guards = await tx
      .select({
        id: schema.users.id,
        name: schema.users.fullName,
        badge: schema.users.badgeNumber,
        distanceM: sql<number | null>`(SELECT ST_Distance(h.center::geography, t.center::geography)
            FROM sites h, sites t WHERE h.id = ${schema.users.homeSiteId} AND t.id = ${s.siteId})`,
      })
      .from(schema.users)
      .where(
        and(
          eq(schema.users.role, "GUARD"),
          eq(schema.users.status, "active"),
          isNull(schema.users.deletedAt),
          exclude.length ? notInArray(schema.users.id, exclude) : undefined,
          sql`NOT EXISTS (SELECT 1 FROM shift_assignments a WHERE a.shift_id = ${s.id}
                AND a.guard_id = ${schema.users.id} AND a.status NOT IN ('cancelled', 'replaced'))`,
        ),
      );
    if (!guards.length) return [];
    const weekFrom = new Date(s.startAt.getTime() - 3.5 * DAY);
    const weekTo = new Date(s.startAt.getTime() + 3.5 * DAY);
    const booked = await tx
      .select({ guardId: asg.guardId, startAt: asg.startAt, endAt: asg.endAt })
      .from(asg)
      .where(
        and(
          inArray(
            asg.guardId,
            guards.map((g) => g.id),
          ),
          notInArray(asg.status, [...INACTIVE]),
          gt(asg.endAt, new Date(Math.min(weekFrom.getTime(), s.startAt.getTime() - 2 * DAY))),
          lt(asg.startAt, new Date(Math.max(weekTo.getTime(), s.endAt.getTime() + 2 * DAY))),
        ),
      );
    const byGuard = new Map<string, { startAt: Date; endAt: Date }[]>();
    for (const b of booked) byGuard.set(b.guardId, [...(byGuard.get(b.guardId) ?? []), b]);
    const out: ReplacementCandidate[] = [];
    for (const g of guards) {
      const mine = byGuard.get(g.id) ?? [];
      const c = checkConflicts(s, mine, rules);
      if (c.blocks.length) continue;
      if (c.warnings.some((w) => w.code === "SHORT_REST" || w.code === "TOO_MANY_HOURS")) continue;
      const hours = mine.reduce((sum, b) => {
        const ms =
          Math.min(b.endAt.getTime(), weekTo.getTime()) -
          Math.max(b.startAt.getTime(), weekFrom.getTime());
        return sum + Math.max(0, ms);
      }, 0);
      out.push({
        guardId: g.id,
        name: g.name,
        badge: g.badge,
        distanceM: g.distanceM === null ? null : Math.round(Number(g.distanceM)),
        hoursThisWeek: Math.round((hours / 3_600_000) * 10) / 10,
        warnings: c.warnings.map((w) => w.code),
      });
    }
    return rankReplacements(out).slice(0, limit);
  }

  /**
   * Puts `guardId` on the shift instead of the booking `oldAssignmentId` (late / absent guard). The new
   * booking starts now if the shift already started, so they are not "late" for time already gone.
   * Rest and hours limits are enforced (no override from here).
   */
  async replaceInTx(
    tx: Tx,
    p: TenantPrincipal,
    oldAssignmentId: string,
    guardId: string,
    ctx: RequestCtx,
  ): Promise<{ assignmentId: string; shiftId: string; siteName: string }> {
    const [old] = await tx.select().from(asg).where(eq(asg.id, oldAssignmentId)).for("update");
    if (!old) throw new AppProblem("NOT_FOUND");
    if (["cancelled", "replaced", "completed", "on_duty"].includes(old.status))
      throw new AppProblem("CONFLICT", "This guard is no longer missing from the shift");
    if (old.guardId === guardId) throw fieldError(["guardId"], "Pick another guard");
    const s = await this.loadShift(tx, p, old.shiftId, true);
    const now = new Date();
    if (s.endAt <= now) throw new AppProblem("CONFLICT", "This shift has ended");
    const from = new Date(Math.max(s.startAt.getTime(), now.getTime()));
    await tx.update(asg).set({ status: "replaced" }).where(eq(asg.id, oldAssignmentId));
    const out = await this.assignInTx(tx, p, { ...s, startAt: from }, guardId, {
      confirm: true,
      source: "manual",
      excludeAssignment: oldAssignmentId,
      allowWarnings: false,
    });
    if (out.status !== "assigned") throw new AppProblem("CONFLICT");
    const [site] = await tx
      .select({ name: schema.sites.name })
      .from(schema.sites)
      .where(eq(schema.sites.id, s.siteId));
    await this.record(tx, p, ctx, "shift.guard_replaced", "shift", s.id, {
      oldAssignmentId,
      oldGuardId: old.guardId,
      guardId,
      assignmentId: out.assignmentId,
      from: from.toISOString(),
    });
    await this.push.send({
      tenantId: p.tenantId,
      userIds: [guardId],
      kind: "replacement",
      data: { shiftId: s.id, site: site?.name ?? "" },
    });
    return { assignmentId: out.assignmentId, shiftId: s.id, siteName: site?.name ?? "" };
  }

  openShiftsForGuard(p: TenantPrincipal) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const now = new Date();
      const rows = await tx
        .select({
          id: sh.id,
          startAt: sh.startAt,
          endAt: sh.endAt,
          requiredGuards: sh.requiredGuards,
          siteName: schema.sites.name,
          siteTimezone: schema.sites.timezone,
          filled: sql<number>`(SELECT count(*)::int FROM shift_assignments a WHERE a.shift_id = ${sh.id} AND a.status NOT IN ('cancelled', 'replaced'))`,
        })
        .from(sh)
        .innerJoin(schema.sites, eq(schema.sites.id, sh.siteId))
        .where(
          and(
            eq(sh.isOpen, true),
            eq(sh.status, "scheduled"),
            gt(sh.startAt, now),
            lt(sh.startAt, new Date(now.getTime() + 14 * DAY)),
            isNull(schema.sites.deletedAt),
          ),
        )
        .orderBy(asc(sh.startAt))
        .limit(200);
      const rules = await this.rules(tx);
      const mine = await this.guardShifts(tx, p.userId, {
        startAt: now,
        endAt: new Date(now.getTime() + 16 * DAY),
      });
      return rows
        .filter((r) => r.filled < r.requiredGuards)
        .filter((r) => {
          const c = checkConflicts(r, mine, rules);
          return (
            c.blocks.length === 0 &&
            c.warnings.every((w) => w.code === "SECOND_SHIFT_NEEDS_APPROVAL")
          );
        })
        .map(({ filled, requiredGuards, ...r }) => ({ ...r, placesLeft: requiredGuards - filled }));
    });
  }

  /** First guard to accept gets it (row lock on the shift). Guards can't override warnings. */
  claimOpenShift(p: TenantPrincipal, shiftId: string, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const [s] = await tx.select().from(sh).where(eq(sh.id, shiftId)).for("update");
      if (!s || s.status !== "scheduled" || !s.isOpen || s.startAt <= new Date())
        throw new AppProblem("NOT_FOUND");
      const out = await this.assignInTx(tx, p, s, p.userId, {
        confirm: true,
        source: "open_shift",
        allowWarnings: false,
      });
      if (out.status !== "assigned") throw new AppProblem("CONFLICT");
      const [{ n }] = (await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(asg)
        .where(and(eq(asg.shiftId, shiftId), notInArray(asg.status, [...INACTIVE])))) as [
        { n: number },
      ];
      if (n >= s.requiredGuards)
        await tx.update(sh).set({ isOpen: false }).where(eq(sh.id, shiftId));
      await this.audit.record(tx, {
        tenantId: p.tenantId,
        actor: { type: "user", id: p.userId },
        action: "shift.open_shift_claimed",
        targetType: "shift",
        targetId: shiftId,
        data: { assignmentId: out.assignmentId, needsApproval: out.needsApproval },
        ctx,
      });
      return out;
    });
  }

  myShifts(p: TenantPrincipal, from: Date, to: Date) {
    return this.tenantDb.run(p.tenantId, (tx) =>
      tx
        .select({
          assignmentId: asg.id,
          shiftId: sh.id,
          startAt: asg.startAt,
          endAt: asg.endAt,
          status: asg.status,
          isSecondary: asg.isSecondary,
          needsApproval: asg.needsApproval,
          siteId: schema.sites.id,
          siteName: schema.sites.name,
          siteTimezone: schema.sites.timezone,
          postName: schema.posts.name,
          instructions: schema.posts.instructions,
        })
        .from(asg)
        .innerJoin(sh, eq(sh.id, asg.shiftId))
        .innerJoin(schema.sites, eq(schema.sites.id, sh.siteId))
        .leftJoin(schema.posts, eq(schema.posts.id, sh.postId))
        .where(
          and(
            eq(asg.guardId, p.userId),
            notInArray(asg.status, [...INACTIVE]),
            gte(asg.endAt, from),
            lt(asg.startAt, to),
          ),
        )
        .orderBy(asc(asg.startAt))
        .limit(200),
    );
  }
}

class NeedsConfirmation extends Error {
  constructor(readonly warnings: Conflict[]) {
    super("needs confirmation");
  }
}
