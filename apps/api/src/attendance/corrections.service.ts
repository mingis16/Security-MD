import { Injectable } from "@nestjs/common";
import { newId, schema, type Tx } from "@guardops/db";
import {
  type CorrectionRequest,
  effectiveAttendance,
  type EffectiveAttendance,
  type ReviewOutcome,
  TenantSettings,
} from "@guardops/shared";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { RequestCtx, TenantPrincipal } from "../auth/principal.js";
import { AuditService } from "../audit/audit.service.js";
import { AppProblem } from "../common/problem.filter.js";
import { fieldError } from "../common/validation.js";
import { SiteScope } from "../tenancy/site-scope.service.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import { PatrolsService } from "../patrols/patrols.service.js";
import { TrackingService } from "../tracking/tracking.service.js";

const ev = schema.attendanceEvents;
const asg = schema.shiftAssignments;
const rv = schema.attendanceReviews;
const ov = schema.attendanceOverrides;

/** Planned statuses a person or the roster owns; attendance never overwrites them. */
const NOT_ATTENDANCE = new Set(["cancelled", "replaced", "on_leave"]);
/** Statuses that only exist because of attendance; with no attendance left, go back to "scheduled". */
const FROM_ATTENDANCE = new Set(["on_duty", "completed"]);

/**
 * Final clock-in/out times per shift (spec §9.8): raw events + reviews + corrections, combined by the
 * shared `effectiveAttendance()`. Every change (new event, review, correction) calls `recompute()`, so
 * the schedule, reports and (Phase 8) pay all read the same numbers.
 */
@Injectable()
export class CorrectionsService {
  constructor(
    private readonly tenantDb: TenantDb,
    private readonly scope: SiteScope,
    private readonly audit: AuditService,
    private readonly patrols: PatrolsService,
    private readonly tracking: TrackingService,
  ) {}

  /** Loads everything for one assignment and works out the final times. */
  async load(tx: Tx, assignmentId: string, settings: TenantSettings) {
    const [a] = await tx
      .select({
        id: asg.id,
        tenantId: asg.tenantId,
        guardId: asg.guardId,
        shiftId: asg.shiftId,
        postId: schema.shifts.postId,
        status: asg.status,
        startAt: asg.startAt,
        endAt: asg.endAt,
        siteId: schema.shifts.siteId,
      })
      .from(asg)
      .innerJoin(schema.shifts, eq(schema.shifts.id, asg.shiftId))
      .where(eq(asg.id, assignmentId));
    if (!a) return null;
    const events = await tx
      .select({
        id: ev.id,
        type: ev.type,
        trustedTime: ev.trustedTime,
        decision: ev.decision,
        reasons: ev.verificationReasons,
        wasOffline: ev.wasOffline,
        timeSource: ev.timeSource,
      })
      .from(ev)
      .where(and(eq(ev.assignmentId, assignmentId), inArray(ev.type, ["CLOCK_IN", "CLOCK_OUT"])))
      .orderBy(asc(ev.trustedTime));
    const reviews = events.length
      ? await tx
          .selectDistinctOn([rv.eventId], { eventId: rv.eventId, outcome: rv.outcome })
          .from(rv)
          .where(
            inArray(
              rv.eventId,
              events.map((e) => e.id),
            ),
          )
          .orderBy(rv.eventId, desc(rv.createdAt))
      : [];
    const latestReview = new Map<string, ReviewOutcome>(reviews.map((r) => [r.eventId, r.outcome]));
    const corrections = await tx
      .select({
        id: ov.id,
        kind: ov.kind,
        correctedTime: ov.correctedTime,
        reason: ov.reason,
        createdAt: ov.createdAt,
        createdBy: ov.createdBy,
        createdByName: schema.users.fullName,
      })
      .from(ov)
      .leftJoin(schema.users, eq(schema.users.id, ov.createdBy))
      .where(eq(ov.assignmentId, assignmentId))
      .orderBy(desc(ov.createdAt));
    const effective = effectiveAttendance({
      events: events.map((e) => ({ ...e, review: latestReview.get(e.id) ?? null })),
      corrections: corrections.map((c) => ({
        kind: c.kind,
        time: c.correctedTime,
        createdAt: c.createdAt,
      })),
      shift: a,
      lateAfterMinutes: settings.shiftRules.lateAfterMinutes,
    });
    return { assignment: a, events, latestReview, corrections, effective };
  }

  /** Writes the final status and minutes late/early onto the assignment row. */
  async recompute(
    tx: Tx,
    assignmentId: string,
    settings: TenantSettings,
  ): Promise<EffectiveAttendance | null> {
    const r = await this.load(tx, assignmentId, settings);
    if (!r || NOT_ATTENDANCE.has(r.assignment.status)) return r?.effective ?? null;
    const { effective, assignment } = r;
    const status =
      effective.status ??
      (FROM_ATTENDANCE.has(assignment.status) ? "scheduled" : assignment.status);
    await tx
      .update(asg)
      .set({
        status,
        lateMinutes: effective.lateMinutes,
        earlyLeaveMinutes: effective.earlyLeaveMinutes,
      })
      .where(eq(asg.id, assignmentId));
    // Patrols follow the final clock times: the row is made at clock-in, its range moves with fixes.
    await this.patrols.sync(tx, assignment, effective, settings);
    // Live tracking too (Phase 6): the shift's tracking row opens at clock-in and closes at clock-out.
    await this.tracking.sync(tx, assignment, effective, settings);
    return effective;
  }

  private async settings(tx: Tx) {
    const [t] = await tx.select({ settings: schema.tenants.settings }).from(schema.tenants);
    return TenantSettings.parse(t?.settings ?? {});
  }

  /** GET /v1/assignments/:id/attendance — original and corrected times, with the history. */
  detail(p: TenantPrincipal, assignmentId: string) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const r = await this.load(tx, assignmentId, await this.settings(tx));
      if (!r) throw new AppProblem("NOT_FOUND");
      await this.scope.assertSite(tx, p, r.assignment.siteId);
      const iso = (d: Date | null) => d?.toISOString() ?? null;
      return {
        assignmentId,
        guardId: r.assignment.guardId,
        status: r.assignment.status,
        startAt: r.assignment.startAt.toISOString(),
        endAt: r.assignment.endAt.toISOString(),
        clockIn: r.effective.clockIn
          ? { ...r.effective.clockIn, time: r.effective.clockIn.time.toISOString() }
          : null,
        clockOut: r.effective.clockOut
          ? { ...r.effective.clockOut, time: r.effective.clockOut.time.toISOString() }
          : null,
        original: {
          clockIn: iso(r.effective.original.clockIn),
          clockOut: iso(r.effective.original.clockOut),
        },
        corrected: r.effective.corrected,
        lateMinutes: r.effective.lateMinutes,
        earlyLeaveMinutes: r.effective.earlyLeaveMinutes,
        events: r.events.map((e) => ({
          ...e,
          trustedTime: e.trustedTime.toISOString(),
          review: r.latestReview.get(e.id) ?? null,
        })),
        corrections: r.corrections.map((c) => ({
          ...c,
          correctedTime: iso(c.correctedTime),
          createdAt: c.createdAt.toISOString(),
        })),
      };
    });
  }

  /**
   * POST /v1/assignments/:id/corrections (attendance.correct — not supervisors, D-042). The raw events
   * stay; a correction row with its reason is added and the shift is recomputed.
   */
  correct(p: TenantPrincipal, assignmentId: string, req: CorrectionRequest, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const settings = await this.settings(tx);
      const r = await this.load(tx, assignmentId, settings);
      if (!r) throw new AppProblem("NOT_FOUND");
      await this.scope.assertSite(tx, p, r.assignment.siteId);
      if (NOT_ATTENDANCE.has(r.assignment.status))
        throw new AppProblem("CONFLICT", "This shift was cancelled or given to someone else");
      const time = req.time ? new Date(req.time) : null;
      if (time) {
        // A correction must be about this shift: within 12 h either side of it.
        const lo = r.assignment.startAt.getTime() - 12 * 3600_000;
        const hi = r.assignment.endAt.getTime() + 12 * 3600_000;
        if (time.getTime() < lo || time.getTime() > hi)
          throw fieldError(["time"], "Pick a time near this shift");
        if (time.getTime() > Date.now() + 60_000)
          throw fieldError(["time"], "The time can't be in the future");
      }
      const id = newId();
      await tx.insert(ov).values({
        id,
        tenantId: p.tenantId,
        assignmentId,
        guardId: r.assignment.guardId,
        kind: req.kind,
        correctedTime: time,
        reason: req.reason,
        createdBy: p.userId,
      });
      const effective = await this.recompute(tx, assignmentId, settings);
      await this.audit.record(tx, {
        tenantId: p.tenantId,
        actor: { type: "user", id: p.userId },
        action: "attendance.corrected",
        targetType: "shift_assignment",
        targetId: assignmentId,
        data: {
          kind: req.kind,
          time: time?.toISOString() ?? null,
          reason: req.reason,
          before: {
            clockIn: r.effective.clockIn?.time.toISOString() ?? null,
            clockOut: r.effective.clockOut?.time.toISOString() ?? null,
          },
          after: {
            clockIn: effective?.clockIn?.time.toISOString() ?? null,
            clockOut: effective?.clockOut?.time.toISOString() ?? null,
          },
        },
        ctx,
      });
      return { id };
    });
  }
}
