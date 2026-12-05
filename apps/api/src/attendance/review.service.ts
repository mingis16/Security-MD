import { Injectable, Logger } from "@nestjs/common";
import { newId, schema, type Tx } from "@guardops/db";
import {
  type GeoPolygon,
  type Position,
  type ReviewRequest,
  TenantSettings,
  type VerificationReason,
} from "@guardops/shared";
import { and, desc, eq, gte, inArray, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import type { RequestCtx, TenantPrincipal } from "../auth/principal.js";
import { AuditService } from "../audit/audit.service.js";
import { AppProblem } from "../common/problem.filter.js";
import { PushNotifier } from "../notify/push.js";
import { Storage, tenantKey } from "../storage/storage.js";
import { SiteScope } from "../tenancy/site-scope.service.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import { CorrectionsService } from "./corrections.service.js";

const ev = schema.attendanceEvents;
const rv = schema.attendanceReviews;
const PAGE = 50;

export interface QueueFilters {
  siteId?: string;
  reason?: VerificationReason;
  kind?: "flagged" | "sampled";
  from?: Date;
  to?: Date;
  before?: Date;
}

/**
 * "Needs checking" (spec §9, §12.2): flagged clock-ins/outs and the random checks, plus registered
 * face photos waiting for a manager. Supervisors see their own sites (D-026) and may approve/reject;
 * changing times is CorrectionsService (attendance.correct).
 */
@Injectable()
export class ReviewService {
  private readonly logger = new Logger("Review");

  constructor(
    private readonly tenantDb: TenantDb,
    private readonly scope: SiteScope,
    private readonly audit: AuditService,
    private readonly storage: Storage,
    private readonly push: PushNotifier,
    private readonly corrections: CorrectionsService,
  ) {}

  private async settings(tx: Tx) {
    const [t] = await tx.select({ settings: schema.tenants.settings }).from(schema.tenants);
    return TenantSettings.parse(t?.settings ?? {});
  }

  /** Events a scoped person may see: at their sites, or (no site yet) guards whose main site is theirs. */
  private eventScope(ids: string[] | null): SQL | undefined {
    if (ids === null) return undefined;
    if (ids.length === 0) return sql`false`;
    return or(
      inArray(ev.siteId, ids),
      and(isNull(ev.siteId), inArray(schema.users.homeSiteId, ids)),
    );
  }

  private readonly needsReview = and(
    or(eq(ev.decision, "flagged"), eq(ev.sampled, true)),
    inArray(ev.type, ["CLOCK_IN", "CLOCK_OUT"]),
    sql`NOT EXISTS (SELECT 1 FROM ${rv} r WHERE r.event_id = ${ev.id})`,
  );

  private async photoUrl(
    p: TenantPrincipal,
    key: string | null,
    receivedAt: Date | null,
    keepDays: number | null,
  ): Promise<{ status: "kept"; url: string } | { status: "deleted"; url: null } | null> {
    if (!key) return null;
    const kept =
      key.startsWith(`${tenantKey(p.tenantId)}/`) &&
      (keepDays === null ||
        !receivedAt ||
        receivedAt.getTime() >= Date.now() - keepDays * 86_400_000);
    return kept
      ? { status: "kept", url: await this.storage.signedUrl(key, 600) }
      : { status: "deleted", url: null };
  }

  /** GET /v1/review-queue */
  queue(p: TenantPrincipal, f: QueueFilters) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const ids = await this.scope.siteIds(tx, p);
      const rows = await tx
        .select({
          id: ev.id,
          type: ev.type,
          trustedTime: ev.trustedTime,
          receivedAt: ev.serverReceivedAt,
          guardId: ev.guardId,
          guardName: schema.users.fullName,
          badgeNumber: schema.users.badgeNumber,
          siteId: ev.siteId,
          siteName: schema.sites.name,
          decision: ev.decision,
          score: ev.verificationScore,
          reasons: ev.verificationReasons,
          sampled: ev.sampled,
          wasOffline: ev.wasOffline,
        })
        .from(ev)
        .innerJoin(schema.users, eq(schema.users.id, ev.guardId))
        .leftJoin(schema.sites, eq(schema.sites.id, ev.siteId))
        .where(
          and(
            this.needsReview,
            this.eventScope(ids),
            f.siteId ? eq(ev.siteId, f.siteId) : undefined,
            f.reason ? sql`${ev.verificationReasons} ? ${f.reason}` : undefined,
            f.kind === "sampled"
              ? and(eq(ev.sampled, true), eq(ev.decision, "accepted"))
              : undefined,
            f.kind === "flagged" ? eq(ev.decision, "flagged") : undefined,
            f.from ? gte(ev.trustedTime, f.from) : undefined,
            f.to ? lt(ev.trustedTime, f.to) : undefined,
            f.before ? lt(ev.serverReceivedAt, f.before) : undefined,
          ),
        )
        .orderBy(desc(ev.serverReceivedAt))
        .limit(PAGE);
      // Registered photos waiting (first page only: there are only ever a few).
      const photos = f.before
        ? []
        : await tx
            .select({
              guardId: schema.users.id,
              guardName: schema.users.fullName,
              badgeNumber: schema.users.badgeNumber,
              submittedAt: schema.users.referencePhotoUpdatedAt,
            })
            .from(schema.users)
            .where(
              and(
                eq(schema.users.role, "GUARD"),
                eq(schema.users.referencePhotoStatus, "pending"),
                isNull(schema.users.deletedAt),
                this.scope.staffCondition(ids),
              ),
            )
            .orderBy(schema.users.referencePhotoUpdatedAt)
            .limit(100);
      return {
        events: rows.map((r) => ({
          ...r,
          trustedTime: r.trustedTime.toISOString(),
          receivedAt: r.receivedAt.toISOString(),
        })),
        referencePhotos: photos.map((r) => ({
          ...r,
          submittedAt: r.submittedAt?.toISOString() ?? null,
        })),
        nextBefore: rows.length === PAGE ? rows.at(-1)!.receivedAt.toISOString() : null,
      };
    });
  }

  /** GET /v1/review-queue/count — for the menu badge. */
  count(p: TenantPrincipal) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const ids = await this.scope.siteIds(tx, p);
      const [e] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(ev)
        .innerJoin(schema.users, eq(schema.users.id, ev.guardId))
        .where(and(this.needsReview, this.eventScope(ids)));
      const [ph] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(schema.users)
        .where(
          and(
            eq(schema.users.role, "GUARD"),
            eq(schema.users.referencePhotoStatus, "pending"),
            isNull(schema.users.deletedAt),
            this.scope.staffCondition(ids),
          ),
        );
      return { events: e?.n ?? 0, referencePhotos: ph?.n ?? 0 };
    });
  }

  /** Loads one event if the person may see it (NOT_FOUND otherwise — don't reveal it exists). */
  private async event(tx: Tx, p: TenantPrincipal, eventId: string) {
    const ids = await this.scope.siteIds(tx, p);
    const [row] = await tx
      .select({
        id: ev.id,
        type: ev.type,
        guardId: ev.guardId,
        assignmentId: ev.assignmentId,
        siteId: ev.siteId,
        decision: ev.decision,
        sampled: ev.sampled,
      })
      .from(ev)
      .innerJoin(schema.users, eq(schema.users.id, ev.guardId))
      .where(and(eq(ev.id, eventId), this.eventScope(ids)));
    if (!row) throw new AppProblem("NOT_FOUND");
    return row;
  }

  /** GET /v1/attendance/:eventId — everything a person needs to decide. */
  detail(p: TenantPrincipal, eventId: string) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      await this.event(tx, p, eventId);
      const settings = await this.settings(tx);
      const [r] = await tx
        .select({
          id: ev.id,
          type: ev.type,
          trustedTime: ev.trustedTime,
          receivedAt: ev.serverReceivedAt,
          timeSource: ev.timeSource,
          clientTime: ev.clientTime,
          guardId: ev.guardId,
          guardName: schema.users.fullName,
          badgeNumber: schema.users.badgeNumber,
          referencePhotoKey: schema.users.referencePhotoKey,
          referencePhotoStatus: schema.users.referencePhotoStatus,
          assignmentId: ev.assignmentId,
          siteId: ev.siteId,
          siteName: schema.sites.name,
          boundary: sql<GeoPolygon | null>`ST_AsGeoJSON(${schema.sites.geofence}, 7)::json`,
          location: sql<{ coordinates: Position } | null>`ST_AsGeoJSON(${ev.location}, 7)::json`,
          accuracyM: ev.accuracyM,
          distanceM: ev.distanceM,
          isMock: ev.isMock,
          integrityVerdict: ev.integrityVerdict,
          wasOffline: ev.wasOffline,
          selfieKey: ev.selfieKey,
          livenessChallenge: ev.livenessChallenge,
          livenessResult: ev.livenessResult,
          qrResult: ev.qrResult,
          decision: ev.decision,
          score: ev.verificationScore,
          reasons: ev.verificationReasons,
          sampled: ev.sampled,
        })
        .from(ev)
        .innerJoin(schema.users, eq(schema.users.id, ev.guardId))
        .leftJoin(schema.sites, eq(schema.sites.id, ev.siteId))
        .where(eq(ev.id, eventId));
      if (!r) throw new AppProblem("NOT_FOUND");
      const history = await tx
        .select({
          id: rv.id,
          outcome: rv.outcome,
          note: rv.note,
          createdAt: rv.createdAt,
          reviewerName: schema.users.fullName,
        })
        .from(rv)
        .leftJoin(schema.users, eq(schema.users.id, rv.reviewerId))
        .where(eq(rv.eventId, eventId))
        .orderBy(desc(rv.createdAt));
      const shift = r.assignmentId
        ? (
            await tx
              .select({
                startAt: schema.shiftAssignments.startAt,
                endAt: schema.shiftAssignments.endAt,
              })
              .from(schema.shiftAssignments)
              .where(eq(schema.shiftAssignments.id, r.assignmentId))
          )[0]
        : undefined;
      const { selfieKey, referencePhotoKey, location, ...rest } = r;
      return {
        ...rest,
        trustedTime: r.trustedTime.toISOString(),
        receivedAt: r.receivedAt.toISOString(),
        clientTime: r.clientTime?.toISOString() ?? null,
        location: location?.coordinates ?? null,
        selfie: await this.photoUrl(
          p,
          selfieKey,
          r.receivedAt,
          settings.attendance.selfieRetentionDays,
        ),
        referencePhoto: await this.photoUrl(p, referencePhotoKey, null, null),
        shift: shift
          ? { startAt: shift.startAt.toISOString(), endAt: shift.endAt.toISOString() }
          : null,
        reviews: history.map((h) => ({ ...h, createdAt: h.createdAt.toISOString() })),
      };
    });
  }

  /** POST /v1/attendance/:eventId/review — approve, or reject with a reason. Latest review wins. */
  review(p: TenantPrincipal, eventId: string, req: ReviewRequest, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const e = await this.event(tx, p, eventId);
      if (e.type !== "CLOCK_IN" && e.type !== "CLOCK_OUT")
        throw new AppProblem("CONFLICT", "Only clock-ins and clock-outs are checked here");
      if (e.decision === "rejected")
        throw new AppProblem(
          "CONFLICT",
          "This one was already refused for safety reasons. Use “Fix times” if the guard really worked.",
        );
      await tx.insert(rv).values({
        id: newId(),
        tenantId: p.tenantId,
        eventId,
        reviewerId: p.userId,
        outcome: req.outcome,
        note: req.note || null,
      });
      if (e.assignmentId)
        await this.corrections.recompute(tx, e.assignmentId, await this.settings(tx));
      await this.audit.record(tx, {
        tenantId: p.tenantId,
        actor: { type: "user", id: p.userId },
        action: req.outcome === "approved" ? "attendance.approved" : "attendance.rejected",
        targetType: "attendance_event",
        targetId: eventId,
        data: { note: req.note ?? null, guardId: e.guardId },
        ctx,
      });
      return { ok: true };
    });
  }

  /** POST /v1/attendance/reviews — approve many at once (only ones not yet checked are touched). */
  bulkApprove(p: TenantPrincipal, eventIds: string[], note: string | undefined, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const ids = await this.scope.siteIds(tx, p);
      const rows = await tx
        .select({ id: ev.id, assignmentId: ev.assignmentId })
        .from(ev)
        .innerJoin(schema.users, eq(schema.users.id, ev.guardId))
        .where(and(inArray(ev.id, eventIds), this.needsReview, this.eventScope(ids)));
      if (rows.length) {
        await tx.insert(rv).values(
          rows.map((r) => ({
            id: newId(),
            tenantId: p.tenantId,
            eventId: r.id,
            reviewerId: p.userId,
            outcome: "approved" as const,
            note: note || null,
          })),
        );
        const settings = await this.settings(tx);
        for (const a of new Set(rows.map((r) => r.assignmentId).filter(Boolean)))
          await this.corrections.recompute(tx, a!, settings);
        await this.audit.record(tx, {
          tenantId: p.tenantId,
          actor: { type: "user", id: p.userId },
          action: "attendance.approved_many",
          targetType: "attendance_event",
          data: { count: rows.length, eventIds: rows.map((r) => r.id), note: note ?? null },
          ctx,
        });
      }
      return { approved: rows.length, skipped: eventIds.length - rows.length };
    });
  }

  /** GET /v1/staff/:id/reference-photo — the confirmed and the waiting photo (signed links). */
  referencePhoto(p: TenantPrincipal, guardId: string) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const g = await this.guard(tx, p, guardId);
      return {
        status: g.referencePhotoStatus,
        updatedAt: g.referencePhotoUpdatedAt?.toISOString() ?? null,
        approved: await this.photoUrl(p, g.referencePhotoKey, null, null),
        pending: await this.photoUrl(p, g.pendingReferencePhotoKey, null, null),
      };
    });
  }

  private async guard(tx: Tx, p: TenantPrincipal, guardId: string) {
    const ids = await this.scope.siteIds(tx, p);
    const [g] = await tx
      .select({
        id: schema.users.id,
        fullName: schema.users.fullName,
        referencePhotoKey: schema.users.referencePhotoKey,
        pendingReferencePhotoKey: schema.users.pendingReferencePhotoKey,
        referencePhotoStatus: schema.users.referencePhotoStatus,
        referencePhotoUpdatedAt: schema.users.referencePhotoUpdatedAt,
      })
      .from(schema.users)
      .where(
        and(
          eq(schema.users.id, guardId),
          eq(schema.users.role, "GUARD"),
          isNull(schema.users.deletedAt),
          this.scope.staffCondition(ids),
        ),
      );
    if (!g) throw new AppProblem("NOT_FOUND");
    return g;
  }

  /**
   * POST /v1/staff/:id/reference-photo/review. Approve: the waiting photo becomes the registered one
   * (the old one is deleted). Reject (with a reason): it is deleted and the app asks for a new one.
   */
  async reviewReference(p: TenantPrincipal, guardId: string, req: ReviewRequest, ctx: RequestCtx) {
    const toDelete = await this.tenantDb.run(p.tenantId, async (tx) => {
      const g = await this.guard(tx, p, guardId);
      if (g.referencePhotoStatus !== "pending" || !g.pendingReferencePhotoKey)
        throw new AppProblem("CONFLICT", "There is no new photo to check");
      const approve = req.outcome === "approved";
      await tx
        .update(schema.users)
        .set(
          approve
            ? {
                referencePhotoKey: g.pendingReferencePhotoKey,
                pendingReferencePhotoKey: null,
                referencePhotoStatus: "approved",
              }
            : { pendingReferencePhotoKey: null, referencePhotoStatus: "rejected" },
        )
        .where(eq(schema.users.id, guardId));
      await this.audit.record(tx, {
        tenantId: p.tenantId,
        actor: { type: "user", id: p.userId },
        action: approve ? "staff.reference_photo_approved" : "staff.reference_photo_rejected",
        targetType: "user",
        targetId: guardId,
        data: { note: req.note ?? null },
        ctx,
      });
      if (!approve)
        await this.push.send({
          tenantId: p.tenantId,
          userIds: [guardId],
          kind: "reference_photo",
          data: { status: "rejected" },
        });
      return approve ? g.referencePhotoKey : g.pendingReferencePhotoKey;
    });
    // Storage is not transactional: delete after the database change is saved.
    if (toDelete)
      await this.storage
        .delete(toDelete)
        .catch((err) => this.logger.warn({ err }, "old registered photo not deleted"));
    return { ok: true };
  }
}
