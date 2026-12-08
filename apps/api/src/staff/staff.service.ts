import { Injectable } from "@nestjs/common";
import { generateRoster, newId, payPeriodStart, schema, type Tx } from "@guardops/db";
import {
  addDays,
  can,
  localDateOf,
  payroll,
  type QuickAddInput,
  ROSTER_HORIZON_DAYS,
  type SalaryChangeInput,
  parseSalary,
  type StaffInput,
  TenantSettings,
} from "@guardops/shared";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNull,
  lt,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { z } from "zod";
import { AuditService, diff } from "../audit/audit.service.js";
import type { RequestCtx, TenantPrincipal } from "../auth/principal.js";
import { SessionsService } from "../auth/sessions.service.js";
import { assertGuardRoom } from "../billing/plan-gate.js";
import { AppProblem } from "../common/problem.filter.js";
import { escapeLike, fieldError, pgError, RESTORE_WINDOW_MS } from "../common/validation.js";
import { SiteScope } from "../tenancy/site-scope.service.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";

const u = schema.users;
const comp = schema.staffCompensation;

export const ListStaffQuery = z.object({
  q: z.string().trim().max(100).optional(),
  siteId: z.uuid().optional(),
  status: z.enum(["active", "disabled", "all"]).default("active"),
  sort: z.enum(["name", "badge", "newest"]).default("name"),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});

/** Plain-words messages for the unique rules on staff. */
function uniqueError(err: unknown): never {
  const e = pgError(err);
  if (e.code === "23505" && e.constraint === "users_tenant_badge_key")
    throw fieldError(["badgeNumber"], "Someone already has this badge number");
  if (e.code === "23505" && e.constraint === "users_tenant_phone_key")
    throw fieldError(["phone"], "Someone already has this phone number");
  if (e.code === "23503" && e.constraint === "users_home_site_fk")
    throw fieldError(["homeSiteId"], "Pick a site from the list");
  throw err;
}

/** Minor units → digit string for JSON (bigint can't be sent as-is). */
const minor = (v: bigint | null | undefined) =>
  v === null || v === undefined ? null : v.toString();

/**
 * Staff = guards (spec §12.2 Staff). Web users (owners, supervisors…) are managed in Users & roles.
 * Salary is never part of a staff record: it lives in `staff_compensation` and is only shown to
 * people with `pay.read` (spec §6).
 */
@Injectable()
export class StaffService {
  constructor(
    private readonly tenantDb: TenantDb,
    private readonly audit: AuditService,
    private readonly scope: SiteScope,
    private readonly sessions: SessionsService,
  ) {}

  private record(
    tx: Tx,
    p: TenantPrincipal,
    ctx: RequestCtx,
    action: string,
    targetId: string,
    data: Record<string, unknown> = {},
  ) {
    return this.audit.record(tx, {
      tenantId: p.tenantId,
      actor: { type: "user", id: p.userId },
      action,
      targetType: "user",
      targetId,
      data,
      ctx,
    });
  }

  private async company(tx: Tx) {
    const [t] = await tx
      .select({
        settings: schema.tenants.settings,
        timezone: schema.tenants.timezone,
        currency: schema.tenants.currency,
      })
      .from(schema.tenants);
    if (!t) throw new AppProblem("NOT_FOUND");
    return { ...t, settings: TenantSettings.parse(t.settings ?? {}) };
  }

  async list(p: TenantPrincipal, q: z.infer<typeof ListStaffQuery>) {
    const showPay = can(p.role, "pay.read");
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const ids = await this.scope.siteIds(tx, p);
      const where: (SQL | undefined)[] = [
        eq(u.role, "GUARD"),
        isNull(u.deletedAt),
        this.scope.staffCondition(ids),
      ];
      if (q.status !== "all") where.push(eq(u.status, q.status));
      if (q.siteId) where.push(eq(u.homeSiteId, q.siteId));
      if (q.q) {
        const like = `%${escapeLike(q.q)}%`;
        where.push(or(ilike(u.fullName, like), ilike(u.badgeNumber, like), ilike(u.phone, like)));
      }
      const order =
        q.sort === "badge"
          ? [asc(u.badgeNumber)]
          : q.sort === "newest"
            ? [desc(u.createdAt)]
            : [asc(u.fullName), asc(u.id)];
      const [total] = await tx
        .select({ n: count() })
        .from(u)
        .where(and(...where));
      const rows = await tx
        .select({
          id: u.id,
          fullName: u.fullName,
          badgeNumber: u.badgeNumber,
          phone: u.phone,
          status: u.status,
          preferredLanguage: u.preferredLanguage,
          homeSiteId: u.homeSiteId,
          homeSiteName: schema.sites.name,
          lastLoginAt: u.lastLoginAt,
          hasDevice: sql<boolean>`EXISTS (SELECT 1 FROM devices d WHERE d.user_id = ${u.id} AND d.revoked_at IS NULL)`,
          ...(showPay && {
            monthlySalaryMinor: sql<
              string | null
            >`(SELECT c.amount_minor::text FROM staff_compensation c
              WHERE c.user_id = ${u.id} AND c.effective_from <= current_date
              ORDER BY c.effective_from DESC, c.created_at DESC LIMIT 1)`,
          }),
        })
        .from(u)
        .leftJoin(schema.sites, eq(schema.sites.id, u.homeSiteId))
        .where(and(...where))
        .orderBy(...order)
        .limit(q.limit)
        .offset(q.offset);
      return { items: rows, total: total?.n ?? 0 };
    });
  }

  private async loadGuard(
    tx: Tx,
    p: TenantPrincipal,
    id: string,
    opts: { includeRemoved?: boolean } = {},
  ) {
    const ids = await this.scope.siteIds(tx, p);
    const where: (SQL | undefined)[] = [
      eq(u.id, id),
      eq(u.role, "GUARD"),
      this.scope.staffCondition(ids),
    ];
    if (!opts.includeRemoved) where.push(isNull(u.deletedAt));
    const [g] = await tx
      .select()
      .from(u)
      .where(and(...where));
    if (!g) throw new AppProblem("NOT_FOUND");
    return g;
  }

  get(p: TenantPrincipal, id: string) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const g = await this.loadGuard(tx, p, id);
      const [device] = await tx
        .select({
          model: schema.devices.model,
          platform: schema.devices.platform,
          boundAt: schema.devices.boundAt,
          lastSeenAt: schema.devices.lastSeenAt,
        })
        .from(schema.devices)
        .where(and(eq(schema.devices.userId, id), isNull(schema.devices.revokedAt)));
      const [site] = g.homeSiteId
        ? await tx
            .select({ name: schema.sites.name })
            .from(schema.sites)
            .where(eq(schema.sites.id, g.homeSiteId))
        : [];
      return {
        id: g.id,
        fullName: g.fullName,
        badgeNumber: g.badgeNumber,
        phone: g.phone,
        status: g.status,
        preferredLanguage: g.preferredLanguage,
        homeSiteId: g.homeSiteId,
        homeSiteName: site?.name ?? null,
        employmentStart: g.employmentStart,
        employmentEnd: g.employmentEnd,
        lastLoginAt: g.lastLoginAt,
        createdAt: g.createdAt,
        device: device ?? null,
      };
    });
  }

  private async insertGuard(tx: Tx, p: TenantPrincipal, input: StaffInput) {
    await assertGuardRoom(tx); // plan guard limit (D-105)
    if (input.homeSiteId) await this.scope.assertSite(tx, p, input.homeSiteId);
    const id = newId();
    try {
      await tx.transaction((sp) =>
        sp.insert(u).values({
          id,
          tenantId: p.tenantId,
          role: "GUARD",
          fullName: input.fullName,
          badgeNumber: input.badgeNumber,
          phone: input.phone ?? null,
          preferredLanguage: input.preferredLanguage,
          homeSiteId: input.homeSiteId ?? null,
          employmentStart: input.employmentStart ?? null,
          employmentEnd: input.employmentEnd ?? null,
        }),
      );
    } catch (err) {
      uniqueError(err);
    }
    return id;
  }

  create(p: TenantPrincipal, input: StaffInput, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const id = await this.insertGuard(tx, p, input);
      await this.record(tx, p, ctx, "staff.created", id, {
        fullName: input.fullName,
        badgeNumber: input.badgeNumber,
      });
      return { id };
    });
  }

  /**
   * Quick-add drawer (spec §12.2): the guard, their salary and their shift pattern in one go, all in one
   * transaction. Salary needs `pay.write`; without it the salary field is refused, not ignored.
   */
  quickAdd(p: TenantPrincipal, input: QuickAddInput, ctx: RequestCtx) {
    if (input.monthlySalary && !can(p.role, "pay.write")) {
      throw new AppProblem("FORBIDDEN", "Only owners, admins and payroll can set salaries");
    }
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const company = await this.company(tx);
      const id = await this.insertGuard(tx, p, input);
      await this.record(tx, p, ctx, "staff.created", id, {
        fullName: input.fullName,
        badgeNumber: input.badgeNumber,
        via: "quick_add",
      });
      let salaryMinor: string | null = null;
      if (input.monthlySalary) {
        const parsed = parseSalary(input.monthlySalary, company.currency);
        if (!parsed.ok) throw fieldError(["monthlySalary"], parsed.message);
        const from = payPeriodStart(new Date(), company.timezone);
        await this.insertSalary(tx, p, ctx, id, {
          amount: parsed.minor,
          effectiveFrom: from,
          reason: null,
          allowances: [],
          currency: company.currency,
          first: true,
        });
        salaryMinor = parsed.minor.toString();
      }
      let shiftsAssigned = 0;
      if (input.rosterTemplateId) {
        const [tpl] = await tx
          .select()
          .from(schema.rosterTemplates)
          .where(
            and(
              eq(schema.rosterTemplates.id, input.rosterTemplateId),
              isNull(schema.rosterTemplates.deletedAt),
            ),
          );
        if (!tpl) throw fieldError(["rosterTemplateId"], "Pick a shift pattern from the list");
        await this.scope.assertSite(tx, p, tpl.siteId);
        await tx
          .update(schema.rosterTemplates)
          .set({ guardIds: [...tpl.guardIds, id] })
          .where(eq(schema.rosterTemplates.id, tpl.id));
        const [site] = await tx
          .select({ timezone: schema.sites.timezone })
          .from(schema.sites)
          .where(eq(schema.sites.id, tpl.siteId));
        const today = localDateOf(new Date(), site?.timezone ?? company.timezone);
        const r = await generateRoster(tx, {
          tenantId: p.tenantId,
          templateId: tpl.id,
          from: today,
          to: addDays(today, ROSTER_HORIZON_DAYS),
          rules: company.settings.shiftRules,
          actorId: p.userId,
        });
        shiftsAssigned = r.assigned;
        await this.audit.record(tx, {
          tenantId: p.tenantId,
          actor: { type: "user", id: p.userId },
          action: "roster.guard_added",
          targetType: "roster_template",
          targetId: tpl.id,
          data: { guardId: id, shiftsAssigned },
          ctx,
        });
      }
      return { id, salaryMinor, shiftsAssigned };
    });
  }

  update(p: TenantPrincipal, id: string, input: StaffInput, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const before = await this.loadGuard(tx, p, id);
      if (input.homeSiteId) await this.scope.assertSite(tx, p, input.homeSiteId);
      const patch = {
        fullName: input.fullName,
        badgeNumber: input.badgeNumber,
        phone: input.phone ?? null,
        preferredLanguage: input.preferredLanguage,
        homeSiteId: input.homeSiteId ?? null,
        employmentStart: input.employmentStart ?? null,
        employmentEnd: input.employmentEnd ?? null,
      };
      try {
        await tx.transaction((sp) => sp.update(u).set(patch).where(eq(u.id, id)));
      } catch (err) {
        uniqueError(err);
      }
      const pick = (r: Record<string, unknown>) =>
        Object.fromEntries(Object.keys(patch).map((k) => [k, r[k]]));
      await this.record(tx, p, ctx, "staff.updated", id, {
        changes: diff(pick(before), pick(patch)),
      });
      return { id };
    });
  }

  /** Switch a guard off / on. Off = signed out of the phone at once, future shifts cancelled. */
  setStatus(p: TenantPrincipal, id: string, status: "active" | "disabled", ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const g = await this.loadGuard(tx, p, id);
      if (g.status === status) return { id, status, cancelledShifts: 0 };
      if (status === "active") await assertGuardRoom(tx);
      await tx.update(u).set({ status }).where(eq(u.id, id));
      let cancelled = 0;
      if (status === "disabled") {
        await this.sessions.revokeAllForUser(tx, p.tenantId, id, "disabled");
        cancelled = await this.cancelFutureAssignments(tx, id);
      }
      await this.record(
        tx,
        p,
        ctx,
        status === "disabled" ? "staff.disabled" : "staff.enabled",
        id,
        { cancelledShifts: cancelled },
      );
      return { id, status, cancelledShifts: cancelled };
    });
  }

  private async cancelFutureAssignments(tx: Tx, guardId: string): Promise<number> {
    const done = await tx
      .update(schema.shiftAssignments)
      .set({ status: "cancelled" })
      .where(
        and(
          eq(schema.shiftAssignments.guardId, guardId),
          sql`${schema.shiftAssignments.startAt} > now()`,
          notInArray(schema.shiftAssignments.status, ["cancelled", "replaced"]),
        ),
      )
      .returning({ id: schema.shiftAssignments.id });
    // Also stop shift patterns from booking them again.
    await tx
      .update(schema.rosterTemplates)
      .set({ guardIds: sql`array_remove(${schema.rosterTemplates.guardIds}, ${guardId}::uuid)` })
      .where(sql`${guardId}::uuid = ANY(${schema.rosterTemplates.guardIds})`);
    return done.length;
  }

  /** Remove (restorable for 30 days). Same effect as switching off, and hidden from lists. */
  remove(p: TenantPrincipal, id: string, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const g = await this.loadGuard(tx, p, id);
      await tx.update(u).set({ deletedAt: new Date(), status: "disabled" }).where(eq(u.id, id));
      await this.sessions.revokeAllForUser(tx, p.tenantId, id, "disabled");
      await tx
        .update(schema.devices)
        .set({ revokedAt: new Date() })
        .where(and(eq(schema.devices.userId, id), isNull(schema.devices.revokedAt)));
      const cancelled = await this.cancelFutureAssignments(tx, id);
      await this.record(tx, p, ctx, "staff.removed", id, {
        fullName: g.fullName,
        cancelledShifts: cancelled,
      });
      return { cancelledShifts: cancelled };
    });
  }

  restore(p: TenantPrincipal, id: string, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const g = await this.loadGuard(tx, p, id, { includeRemoved: true });
      // An erased person can never come back (D-119).
      if (!g.deletedAt || g.erasedAt || Date.now() - g.deletedAt.getTime() > RESTORE_WINDOW_MS)
        throw new AppProblem("NOT_FOUND");
      await assertGuardRoom(tx);
      try {
        await tx.transaction((sp) =>
          sp.update(u).set({ deletedAt: null, status: "active" }).where(eq(u.id, id)),
        );
      } catch (err) {
        uniqueError(err); // someone else got the badge or phone in the meantime
      }
      await this.record(tx, p, ctx, "staff.restored", id, { fullName: g.fullName });
    });
  }

  /** "Reset phone": the guard's phone is unlinked; they activate again with a new code. */
  resetDevice(p: TenantPrincipal, id: string, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      await this.loadGuard(tx, p, id);
      const done = await tx
        .update(schema.devices)
        .set({ revokedAt: new Date() })
        .where(and(eq(schema.devices.userId, id), isNull(schema.devices.revokedAt)))
        .returning({ id: schema.devices.id });
      await this.sessions.revokeAllForUser(tx, p.tenantId, id, "device_reset");
      await this.record(tx, p, ctx, "staff.device_reset", id, { devices: done.length });
      return { devicesUnlinked: done.length };
    });
  }

  // ── Pay section (spec §11.1) ─────────────────────────────────────────────────────────────────

  /** Current salary, history and today's daily wage (with what it was divided by). */
  pay(p: TenantPrincipal, id: string) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      await this.loadGuard(tx, p, id, { includeRemoved: true });
      const company = await this.company(tx);
      const history = await tx
        .select()
        .from(comp)
        .where(eq(comp.userId, id))
        .orderBy(desc(comp.effectiveFrom), desc(comp.createdAt))
        .limit(200);
      const today = localDateOf(new Date(), company.timezone);
      const current = history.find((h) => h.effectiveFrom <= today) ?? null;
      const upcoming = history.find((h) => h.effectiveFrom > today) ?? null;
      const [year, month] = [Number(today.slice(0, 4)), Number(today.slice(5, 7))];
      const scheduledWorkDays = await this.scheduledWorkDays(
        tx,
        id,
        `${today.slice(0, 7)}-01`,
        company,
      );
      const wage = current
        ? payroll.dailyWage({
            monthlySalaryMinor: current.amountMinor,
            method: company.settings.pay.dailyRateMethod,
            fixedDays: company.settings.pay.fixedDays,
            year,
            month,
            scheduledWorkDays,
          })
        : null;
      const creators = new Map<string, string>();
      const creatorIds = [...new Set(history.map((h) => h.createdBy).filter(Boolean))] as string[];
      if (creatorIds.length) {
        const people = await tx
          .select({ id: u.id, name: u.fullName })
          .from(u)
          .where(inArray(u.id, creatorIds));
        for (const person of people) creators.set(person.id, person.name);
      }
      return {
        currency: company.currency,
        payPeriodStart: payPeriodStart(new Date(), company.timezone),
        rules: {
          dailyRateMethod: company.settings.pay.dailyRateMethod,
          fixedDays: company.settings.pay.fixedDays,
        },
        scheduledWorkDays,
        current: current && {
          amountMinor: minor(current.amountMinor),
          effectiveFrom: current.effectiveFrom,
          allowances: current.allowances,
        },
        upcoming: upcoming && {
          amountMinor: minor(upcoming.amountMinor),
          effectiveFrom: upcoming.effectiveFrom,
          allowances: upcoming.allowances,
        },
        dailyWage:
          wage && wage.ok
            ? {
                amountMinor: minor(wage.amountMinor),
                divisor: wage.divisor,
                method: wage.method,
                estimate: wage.estimate,
              }
            : wage
              ? { amountMinor: null, reason: wage.reason }
              : null,
        history: history.map((h) => ({
          id: h.id,
          amountMinor: minor(h.amountMinor),
          currency: h.currency,
          effectiveFrom: h.effectiveFrom,
          allowances: h.allowances,
          reason: h.reason,
          source: h.source,
          createdAt: h.createdAt,
          createdBy: h.createdBy ? (creators.get(h.createdBy) ?? null) : null,
        })),
      };
    });
  }

  /** Work days the guard is scheduled for in the month starting at `monthStart` (for SCHEDULED_SHIFTS). */
  private async scheduledWorkDays(
    tx: Tx,
    guardId: string,
    monthStart: string,
    company: { timezone: string; settings: TenantSettings },
  ) {
    const next = `${addDays(monthStart, 32).slice(0, 7)}-01`;
    const rows = await tx
      .select({
        minutes: sql<number>`(extract(epoch from (${schema.shiftAssignments.endAt} - ${schema.shiftAssignments.startAt})) / 60)::int`,
      })
      .from(schema.shiftAssignments)
      .where(
        and(
          eq(schema.shiftAssignments.guardId, guardId),
          notInArray(schema.shiftAssignments.status, ["cancelled", "replaced"]),
          gte(
            schema.shiftAssignments.startAt,
            sql`(${monthStart}::date)::timestamp AT TIME ZONE ${company.timezone}`,
          ),
          lt(
            schema.shiftAssignments.startAt,
            sql`(${next}::date)::timestamp AT TIME ZONE ${company.timezone}`,
          ),
        ),
      );
    return payroll.countWorkDays(
      rows.map((r) => r.minutes),
      company.settings.pay.longShiftDoubleDayHours,
    );
  }

  private async insertSalary(
    tx: Tx,
    p: TenantPrincipal,
    ctx: RequestCtx,
    userId: string,
    v: {
      amount: bigint;
      effectiveFrom: string;
      reason: string | null;
      allowances: schema.AllowanceRow[];
      currency: string;
      first: boolean;
    },
  ) {
    const id = newId();
    await tx.insert(comp).values({
      id,
      tenantId: p.tenantId,
      userId,
      effectiveFrom: v.effectiveFrom,
      amountMinor: v.amount,
      currency: v.currency,
      allowances: v.allowances,
      reason: v.reason,
      createdBy: p.userId,
    });
    await this.audit.record(tx, {
      tenantId: p.tenantId,
      actor: { type: "user", id: p.userId },
      action: v.first ? "pay.salary_set" : "pay.salary_changed",
      targetType: "user",
      targetId: userId,
      data: {
        amountMinor: v.amount.toString(),
        currency: v.currency,
        effectiveFrom: v.effectiveFrom,
        reason: v.reason,
        allowances: v.allowances,
      },
      ctx,
    });
    return id;
  }

  /** Set or change a salary. A change adds a new row; old rows are never overwritten (spec §11.1). */
  setSalary(p: TenantPrincipal, id: string, input: SalaryChangeInput, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      await this.loadGuard(tx, p, id);
      const company = await this.company(tx);
      const parsed = parseSalary(input.monthlySalary, company.currency);
      if (!parsed.ok) throw fieldError(["monthlySalary"], parsed.message);
      const allowances: schema.AllowanceRow[] = input.allowances.map((a, i) => {
        const r = parseSalary(a.amount, company.currency);
        if (!r.ok) throw fieldError(["allowances", i, "amount"], r.message);
        return {
          kind: a.kind,
          ...(a.label && { label: a.label }),
          amountMinor: r.minor.toString(),
        };
      });
      const [{ n }] = (await tx.select({ n: count() }).from(comp).where(eq(comp.userId, id))) as [
        { n: number },
      ];
      const first = n === 0;
      if (!first && !input.reason) throw fieldError(["reason"], "Say why the salary is changing");
      await this.insertSalary(tx, p, ctx, id, {
        amount: parsed.minor,
        effectiveFrom: input.effectiveFrom,
        reason: input.reason ?? null,
        allowances,
        currency: company.currency,
        first,
      });
      return { ok: true };
    });
  }

  // ── Site scopes for supervisors / client viewers (Users & roles) ─────────────────────────────

  getScopes(p: TenantPrincipal, userId: string) {
    return this.tenantDb.run(p.tenantId, (tx) => this.scope.scopesFor(tx, userId));
  }

  setScopes(p: TenantPrincipal, userId: string, siteIds: string[], ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const [target] = await tx
        .select({ role: u.role })
        .from(u)
        .where(and(eq(u.id, userId), isNull(u.deletedAt)));
      if (!target) throw new AppProblem("NOT_FOUND");
      if (target.role !== "SUPERVISOR" && target.role !== "CLIENT_VIEWER") {
        throw new AppProblem(
          "CONFLICT",
          "Only supervisors and client viewers are limited to sites",
        );
      }
      const before = await this.scope.scopesFor(tx, userId);
      await tx.delete(schema.userSiteScopes).where(eq(schema.userSiteScopes.userId, userId));
      if (siteIds.length) {
        try {
          await tx.transaction((sp) =>
            sp.insert(schema.userSiteScopes).values(
              [...new Set(siteIds)].map((siteId) => ({
                id: newId(),
                tenantId: p.tenantId,
                userId,
                siteId,
                createdBy: p.userId,
              })),
            ),
          );
        } catch (err) {
          if (pgError(err).code === "23503")
            throw fieldError(["siteIds"], "Pick sites from the list");
          throw err;
        }
      }
      await this.audit.record(tx, {
        tenantId: p.tenantId,
        actor: { type: "user", id: p.userId },
        action: "user.sites_changed",
        targetType: "user",
        targetId: userId,
        data: { from: before, to: siteIds },
        ctx,
      });
      return { siteIds };
    });
  }
}
