/**
 * Roster generation (spec §8 roster_templates → shifts; DECISIONS D-025: 4 weeks ahead).
 * Shared by the API (right after a pattern is saved) and the worker (nightly top-up), so both make
 * exactly the same shifts. Safe to run again and again: a unique index on (template, start) means a
 * repeat run changes nothing.
 */
import {
  addDays,
  checkConflicts,
  expandRoster,
  localDateOf,
  ROSTER_HORIZON_DAYS,
  RosterRule,
  type ShiftRules,
  TenantSettings,
  type TimeRange,
  toIsoDate,
  zonedToUtc,
} from "@guardops/shared";
import { and, eq, gte, inArray, isNull, lt, lte, notInArray, or, sql } from "drizzle-orm";
import type { z } from "zod";
import { type Db, newId, type Tx, withTenant } from "../client";
import {
  auditLogs,
  platformAuditLogs,
  rosterTemplates,
  shiftAssignments,
  shifts,
  sites,
  tenants,
  users,
} from "../schema";

type Rules = Pick<
  z.infer<typeof ShiftRules>,
  "doubleShiftPolicy" | "maxHoursPerDay" | "minRestHours"
>;

export interface RosterGenerateOptions {
  tenantId: string;
  templateId: string;
  /** Local dates (site timezone), inclusive. */
  from: string;
  to: string;
  rules: Rules;
  actorId: string | null;
  /** Never create or change shifts that start before this moment (default: now). */
  notBefore?: Date;
}

export interface RosterGenerateResult {
  created: number;
  cancelled: number;
  assigned: number;
  /** Pattern guards who could not be put on a shift, with the plain-words reason. */
  skipped: { guardId: string; startAt: string; reason: string }[];
}

const INACTIVE = ["cancelled", "replaced"] as const;

export async function generateRoster(
  tx: Tx,
  o: RosterGenerateOptions,
): Promise<RosterGenerateResult> {
  const result: RosterGenerateResult = { created: 0, cancelled: 0, assigned: 0, skipped: [] };
  const notBefore = o.notBefore ?? new Date();

  const [tpl] = await tx
    .select()
    .from(rosterTemplates)
    .where(and(eq(rosterTemplates.id, o.templateId), isNull(rosterTemplates.deletedAt)));
  if (!tpl) return result;
  const [site] = await tx
    .select({ timezone: sites.timezone, deletedAt: sites.deletedAt })
    .from(sites)
    .where(eq(sites.id, tpl.siteId));
  if (!site || site.deletedAt) return result;

  const rule = RosterRule.parse(tpl.rule);
  const occurrences = expandRoster(
    {
      startTime: tpl.startTime.slice(0, 5),
      durationMinutes: tpl.durationMinutes,
      rule,
      activeFrom: tpl.activeFrom,
      activeUntil: tpl.activeUntil,
    },
    o.from,
    o.to,
    site.timezone,
  ).filter((occ) => occ.startAt >= notBefore);

  // The whole window in UTC (local midnight of `from` to local midnight after `to`).
  const windowStart = new Date(
    Math.max(zonedToUtc(o.from, "00:00", site.timezone).getTime(), notBefore.getTime()),
  );
  const windowEnd = zonedToUtc(addDays(o.to, 1), "00:00", site.timezone);

  {
    // 1. Shifts from an older version of this pattern that no longer match are cancelled.
    const keep = new Set(
      occurrences.map((occ) => `${occ.startAt.getTime()}|${occ.endAt.getTime()}`),
    );
    const existing = await tx
      .select({ id: shifts.id, startAt: shifts.startAt, endAt: shifts.endAt })
      .from(shifts)
      .where(
        and(
          eq(shifts.templateId, tpl.id),
          eq(shifts.status, "scheduled"),
          gte(shifts.startAt, windowStart),
          lt(shifts.startAt, windowEnd),
        ),
      );
    const stale = existing
      .filter((s) => !keep.has(`${s.startAt.getTime()}|${s.endAt.getTime()}`))
      .map((s) => s.id);
    if (stale.length > 0) {
      await tx
        .update(shifts)
        .set({ status: "cancelled", cancelReason: "pattern_changed" })
        .where(inArray(shifts.id, stale));
      await tx
        .update(shiftAssignments)
        .set({ status: "cancelled" })
        .where(
          and(
            inArray(shiftAssignments.shiftId, stale),
            notInArray(shiftAssignments.status, [...INACTIVE]),
          ),
        );
      result.cancelled = stale.length;
    }
  }

  if (occurrences.length > 0) {
    // 2. Insert the pattern's shifts; ones cancelled by an earlier pattern change come back.
    const rows = await tx
      .insert(shifts)
      .values(
        occurrences.map((occ) => ({
          id: newId(),
          tenantId: o.tenantId,
          siteId: tpl.siteId,
          postId: tpl.postId,
          templateId: tpl.id,
          startAt: occ.startAt,
          endAt: occ.endAt,
          requiredGuards: tpl.requiredGuards,
          createdBy: o.actorId,
        })),
      )
      .onConflictDoUpdate({
        target: [shifts.tenantId, shifts.templateId, shifts.startAt],
        targetWhere: sql`template_id IS NOT NULL`,
        set: {
          status: "scheduled",
          cancelReason: null,
          endAt: sql`excluded.end_at`,
          requiredGuards: sql`excluded.required_guards`,
          postId: sql`excluded.post_id`,
        },
        // Shifts cancelled by a pattern change or a removed (now restored) site come back.
        setWhere: sql`${shifts.status} = 'cancelled' AND ${shifts.cancelReason} IN ('pattern_changed', 'site_removed')`,
      })
      .returning({ id: shifts.id, inserted: sql<boolean>`(xmax = 0)` });
    result.created = rows.filter((r) => r.inserted).length;

    // 3. Put the pattern's guards on every shift in the window.
    if (tpl.guardIds.length > 0) {
      await assignPatternGuards(tx, o, tpl, windowStart, windowEnd, result);
    }
  }

  await tx
    .update(rosterTemplates)
    .set({
      generatedUntil: sql`GREATEST(COALESCE(${rosterTemplates.generatedUntil}, ${o.to}::date), ${o.to}::date)`,
    })
    .where(eq(rosterTemplates.id, tpl.id));
  return result;
}

async function assignPatternGuards(
  tx: Tx,
  o: RosterGenerateOptions,
  tpl: typeof rosterTemplates.$inferSelect,
  windowStart: Date,
  windowEnd: Date,
  result: RosterGenerateResult,
) {
  const guards = await tx
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        inArray(users.id, tpl.guardIds),
        eq(users.role, "GUARD"),
        eq(users.status, "active"),
        isNull(users.deletedAt),
      ),
    );
  const patternShifts = await tx
    .select({
      id: shifts.id,
      startAt: shifts.startAt,
      endAt: shifts.endAt,
      required: shifts.requiredGuards,
    })
    .from(shifts)
    .where(
      and(
        eq(shifts.templateId, tpl.id),
        eq(shifts.status, "scheduled"),
        gte(shifts.startAt, windowStart),
        lt(shifts.startAt, windowEnd),
      ),
    )
    .orderBy(shifts.startAt);
  if (patternShifts.length === 0 || guards.length === 0) return;

  const ids = patternShifts.map((s) => s.id);
  const dayMs = 86_400_000;
  const active = await tx
    .select({
      shiftId: shiftAssignments.shiftId,
      guardId: shiftAssignments.guardId,
      startAt: shiftAssignments.startAt,
      endAt: shiftAssignments.endAt,
    })
    .from(shiftAssignments)
    .where(
      and(
        notInArray(shiftAssignments.status, [...INACTIVE]),
        gte(shiftAssignments.endAt, new Date(windowStart.getTime() - dayMs)),
        lte(shiftAssignments.startAt, new Date(windowEnd.getTime() + 2 * dayMs)),
        or(
          inArray(shiftAssignments.shiftId, ids),
          inArray(
            shiftAssignments.guardId,
            guards.map((g) => g.id),
          ),
        ),
      ),
    );

  const filled = new Map<string, number>();
  const byGuard = new Map<string, TimeRange[]>();
  const onShift = new Set<string>();
  for (const a of active) {
    filled.set(a.shiftId, (filled.get(a.shiftId) ?? 0) + 1);
    onShift.add(`${a.shiftId}|${a.guardId}`);
    const list = byGuard.get(a.guardId) ?? [];
    list.push({ startAt: a.startAt, endAt: a.endAt });
    byGuard.set(a.guardId, list);
  }

  for (const s of patternShifts) {
    for (const g of guards) {
      if (onShift.has(`${s.id}|${g.id}`)) continue;
      if ((filled.get(s.id) ?? 0) >= s.required) break;
      const mine = byGuard.get(g.id) ?? [];
      const check = checkConflicts({ startAt: s.startAt, endAt: s.endAt }, mine, o.rules);
      if (check.blocks.length > 0) {
        result.skipped.push({
          guardId: g.id,
          startAt: s.startAt.toISOString(),
          reason: check.blocks[0]!.message,
        });
        continue;
      }
      try {
        // A savepoint, so one clash (e.g. a booking made a moment ago) can't undo the whole run.
        await tx.transaction(async (sp) => {
          await sp.insert(shiftAssignments).values({
            id: newId(),
            tenantId: o.tenantId,
            shiftId: s.id,
            guardId: g.id,
            startAt: s.startAt,
            endAt: s.endAt,
            source: "template",
            isSecondary: check.isSecondShift,
            needsApproval: check.needsApproval,
            createdBy: o.actorId,
          });
        });
      } catch {
        result.skipped.push({
          guardId: g.id,
          startAt: s.startAt.toISOString(),
          reason: "This guard already works at this time",
        });
        continue;
      }
      result.assigned++;
      filled.set(s.id, (filled.get(s.id) ?? 0) + 1);
      onShift.add(`${s.id}|${g.id}`);
      mine.push({ startAt: s.startAt, endAt: s.endAt });
      byGuard.set(g.id, mine);
    }
  }
}

export interface TopUpResult {
  tenants: number;
  templates: number;
  created: number;
  assigned: number;
  skipped: number;
  failedTenants: string[];
}

/**
 * Nightly top-up (worker). Keeps every active pattern generated ROSTER_HORIZON_DAYS ahead.
 * Finding the companies that need it is the only cross-tenant step: it uses the platform role and is
 * written to platform_audit_logs. The shifts themselves are made per company under RLS, and each
 * company gets its own audit row. One company failing never stops the others.
 */
export async function topUpRosters(
  platformDb: Db,
  appDb: Db,
  now: Date = new Date(),
): Promise<TopUpResult> {
  const result: TopUpResult = {
    tenants: 0,
    templates: 0,
    created: 0,
    assigned: 0,
    skipped: 0,
    failedTenants: [],
  };
  // Widest window across time zones: a date a day ahead of UTC still counts as "behind" if unsure.
  const horizon = addDays(toIsoDate(now), ROSTER_HORIZON_DAYS - 1);
  const due = await platformDb.transaction(async (tx) => {
    const rows = await tx
      .selectDistinct({ tenantId: rosterTemplates.tenantId })
      .from(rosterTemplates)
      .innerJoin(tenants, eq(tenants.id, rosterTemplates.tenantId))
      .where(
        and(
          isNull(rosterTemplates.deletedAt),
          // Paused for non-payment: the office is read-only but guards keep working (D-101).
          or(
            inArray(tenants.status, ["trial", "active", "past_due"]),
            and(eq(tenants.status, "suspended"), eq(tenants.suspendedFor, "nonpayment")),
          ),
          or(isNull(rosterTemplates.generatedUntil), lt(rosterTemplates.generatedUntil, horizon)),
          or(isNull(rosterTemplates.activeUntil), gte(rosterTemplates.activeUntil, toIsoDate(now))),
        ),
      );
    await tx.insert(platformAuditLogs).values({
      id: newId(),
      actorType: "system",
      actorId: null,
      actorName: "worker",
      action: "roster.nightly_top_up_scan",
      data: { tenants: rows.length, horizon },
    });
    return rows.map((r) => r.tenantId);
  });

  for (const tenantId of due) {
    try {
      const r = await withTenant(appDb, tenantId, async (tx) => {
        const [t] = await tx
          .select({ settings: tenants.settings })
          .from(tenants)
          .where(eq(tenants.id, tenantId));
        const rules = TenantSettings.parse(t?.settings ?? {}).shiftRules;
        const tpls = await tx
          .select({ id: rosterTemplates.id, timezone: sites.timezone })
          .from(rosterTemplates)
          .innerJoin(sites, eq(sites.id, rosterTemplates.siteId))
          .where(and(isNull(rosterTemplates.deletedAt), isNull(sites.deletedAt)));
        const sum = { templates: 0, created: 0, assigned: 0, skipped: 0 };
        for (const tpl of tpls) {
          const today = localDateOf(now, tpl.timezone);
          const g = await generateRoster(tx, {
            tenantId,
            templateId: tpl.id,
            from: today,
            to: addDays(today, ROSTER_HORIZON_DAYS),
            rules,
            actorId: null,
            notBefore: now,
          });
          sum.templates += 1;
          sum.created += g.created;
          sum.assigned += g.assigned;
          sum.skipped += g.skipped.length;
        }
        await tx.insert(auditLogs).values({
          id: newId(),
          tenantId,
          actorType: "system",
          actorId: null,
          actorName: "worker",
          action: "schedule.roster_topped_up",
          data: sum,
        });
        return sum;
      });
      result.tenants += 1;
      result.templates += r.templates;
      result.created += r.created;
      result.assigned += r.assigned;
      result.skipped += r.skipped;
    } catch {
      result.failedTenants.push(tenantId);
    }
  }
  return result;
}
