import { createHash } from "node:crypto";
import { Inject, Injectable, Logger } from "@nestjs/common";
import { newId, schema, selfieKeys, type Tx } from "@guardops/db";
import {
  type ClockBatchRequest,
  type ClockBatchResponse,
  clockTampered,
  computeTrustedTime,
  type EventResult,
  type GeoPolygon,
  type GuardEventPayload as GuardEventPayloadT,
  GuardEventPayload,
  type GuardHelp,
  type GuardShiftCard,
  type GuardToday,
  MAX_SELFIE_BYTES,
  type Position,
  TenantSettings,
  type TimeAnchor,
  type VerificationReason,
} from "@guardops/shared";
import { and, asc, desc, eq, gte, inArray, isNull, lt, notInArray, or, sql } from "drizzle-orm";
import type { TenantPrincipal } from "../auth/principal.js";
import { AppProblem } from "../common/problem.filter.js";
import { ENV, type Env } from "../config/env.js";
import { PushNotifier } from "../notify/push.js";
import { JobQueue } from "../queue/job-queue.js";
import { Storage, tenantKey } from "../storage/storage.js";
import { SiteScope } from "../tenancy/site-scope.service.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import { decide, parseDeviceKey, selfieRequired, signatureValid } from "./verify.js";

const ev = schema.attendanceEvents;
const asg = schema.shiftAssignments;
const sh = schema.shifts;
const INACTIVE = ["cancelled", "replaced"] as const;
/** Clocking in up to this long before the shift starts is normal (arriving early). */
const EARLY_CLOCK_IN_MS = 60 * 60_000;
/** Clocking out this long after the shift ended still counts as for that shift. */
const LATE_CLOCK_OUT_MS = 6 * 3600_000;

type Company = Awaited<ReturnType<AttendanceService["company"]>>;

/**
 * Clock in / out and SOS from the guard app (spec §9, §12.1), plus what the app shows (today, help)
 * and what the admin app shows (a guard's clock-ins, recent SOS).
 */
@Injectable()
export class AttendanceService {
  private readonly logger = new Logger("Attendance");

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly tenantDb: TenantDb,
    private readonly storage: Storage,
    private readonly queue: JobQueue,
    private readonly push: PushNotifier,
    private readonly scope: SiteScope,
  ) {}

  private async company(tx: Tx) {
    const [t] = await tx
      .select({
        name: schema.tenants.name,
        branding: schema.tenants.branding,
        settings: schema.tenants.settings,
      })
      .from(schema.tenants);
    if (!t) throw new AppProblem("NOT_FOUND");
    return { ...t, settings: TenantSettings.parse(t.settings ?? {}) };
  }

  /**
   * The phone's device session. Access tokens are stateless for 15 min, so a phone that was replaced
   * (new activation revokes its session) is stopped here at once, not when its token runs out.
   */
  private async sessionDevice(tx: Tx, p: TenantPrincipal): Promise<string> {
    const [s] = await tx
      .select({
        deviceId: schema.sessions.deviceId,
        revokedAt: schema.sessions.revokedAt,
        expiresAt: schema.sessions.expiresAt,
      })
      .from(schema.sessions)
      .where(eq(schema.sessions.id, p.sessionId));
    if (!s || s.revokedAt || s.expiresAt < new Date()) throw new AppProblem("UNAUTHENTICATED");
    if (!s.deviceId) throw new AppProblem("FORBIDDEN", "Use the guard app on your own phone");
    return s.deviceId;
  }

  // ── ingest ──────────────────────────────────────────────────────────────────────────────────────

  async ingest(p: TenantPrincipal, batch: ClockBatchRequest): Promise<ClockBatchResponse> {
    const now = new Date();
    const { company, sessionDeviceId, anchors } = await this.tenantDb.run(
      p.tenantId,
      async (tx) => {
        const company = await this.company(tx);
        const sessionDeviceId = await this.sessionDevice(tx, p);
        // Anchors for every boot mentioned in the batch, read BEFORE the current one is saved.
        const bootIds = new Set<string>();
        for (const e of batch.events) {
          const m = /"bootId"\s*:\s*"([^"]{1,64})"/.exec(e.payload);
          if (m) bootIds.add(m[1]!);
        }
        const rows = bootIds.size
          ? await tx
              .select()
              .from(schema.deviceTimeAnchors)
              .where(
                and(
                  eq(schema.deviceTimeAnchors.deviceId, sessionDeviceId),
                  inArray(schema.deviceTimeAnchors.bootId, [...bootIds]),
                ),
              )
          : [];
        const anchors = new Map<string, TimeAnchor>(
          rows.map((r) => [
            r.bootId,
            { bootId: r.bootId, elapsedMs: r.elapsedMs, serverTime: r.serverTime },
          ]),
        );
        // "Right now, this boot's monotonic clock reads batch.clock.elapsedMs" (spec §9.5).
        await tx
          .insert(schema.deviceTimeAnchors)
          .values({
            id: newId(),
            tenantId: p.tenantId,
            deviceId: sessionDeviceId,
            bootId: batch.clock.bootId,
            elapsedMs: batch.clock.elapsedMs,
            serverTime: now,
          })
          .onConflictDoUpdate({
            target: [
              schema.deviceTimeAnchors.tenantId,
              schema.deviceTimeAnchors.deviceId,
              schema.deviceTimeAnchors.bootId,
            ],
            set: { elapsedMs: batch.clock.elapsedMs, serverTime: now },
          });
        await tx
          .update(schema.devices)
          .set({ lastSeenAt: now })
          .where(eq(schema.devices.id, sessionDeviceId));
        return { company, sessionDeviceId, anchors };
      },
    );

    const results: EventResult[] = [];
    for (const signed of batch.events) {
      try {
        results.push(
          await this.ingestOne(p, signed, { now, batch, company, sessionDeviceId, anchors }),
        );
      } catch (err) {
        // One bad event must not block the rest of the queue; the phone retries it later.
        this.logger.error({ err, tenantId: p.tenantId }, "attendance event failed");
        results.push({ id: null, status: "invalid", reasons: [], trustedTime: null });
      }
    }
    return { serverTime: now.toISOString(), results };
  }

  private async ingestOne(
    p: TenantPrincipal,
    signed: { payload: string; signature: string },
    c: {
      now: Date;
      batch: ClockBatchRequest;
      company: Company;
      sessionDeviceId: string;
      anchors: Map<string, TimeAnchor>;
    },
  ): Promise<EventResult> {
    let body: GuardEventPayloadT;
    try {
      body = GuardEventPayload.parse(JSON.parse(signed.payload));
    } catch {
      return { id: null, status: "invalid", reasons: [], trustedTime: null };
    }
    const { now, company } = c;
    const reasons = new Set<VerificationReason>();

    // Already stored? (the phone retries until it hears back — idempotent by event id)
    const existing = await this.tenantDb.run(p.tenantId, (tx) =>
      tx
        .select({
          decision: ev.decision,
          reasons: ev.verificationReasons,
          trustedTime: ev.trustedTime,
        })
        .from(ev)
        .where(eq(ev.id, body.id)),
    );
    if (existing[0]) {
      return {
        id: body.id,
        status: "duplicate",
        reasons: existing[0].reasons as VerificationReason[],
        trustedTime: existing[0].trustedTime.toISOString(),
      };
    }

    // ── device + signature (always on, spec §9) ──
    const device = await this.tenantDb.run(p.tenantId, async (tx) => {
      const [d] = await tx
        .select()
        .from(schema.devices)
        .where(and(eq(schema.devices.id, body.deviceId), eq(schema.devices.userId, p.userId)));
      return d ?? null;
    });
    const storeDeviceId = device?.id ?? c.sessionDeviceId;
    let sigOk = false;
    if (!device) reasons.add("DEVICE_NOT_BOUND");
    else if (device.revokedAt) reasons.add("DEVICE_REVOKED");
    else if (!device.publicKey) reasons.add("DEVICE_NOT_BOUND");
    if (device?.publicKey) {
      const key = parseDeviceKey(device.publicKey);
      sigOk = !!key && signatureValid(key, signed.payload, signed.signature);
      if (!sigOk) reasons.add("BAD_SIGNATURE");
    }

    // ── time (spec §9.5) ──
    const trusted = computeTrustedTime({
      now,
      batchClock: c.batch.clock,
      event: body,
      anchor: c.anchors.get(body.clock.bootId) ?? null,
    });
    if (trusted.source === "unverified") reasons.add("TIME_UNVERIFIED");
    if (clockTampered(body.clientTime, trusted)) reasons.add("CLOCK_TAMPERED");

    const loc = body.location;
    if (loc?.mocked) reasons.add("MOCK_LOCATION");
    const isClock = body.type === "CLOCK_IN" || body.type === "CLOCK_OUT";

    return this.tenantDb.run(p.tenantId, async (tx) => {
      // ── shift ──
      let shift: {
        assignmentId: string;
        shiftId: string;
        siteId: string;
        status: string;
        startAt: Date;
        endAt: Date;
        accuracyThresholdM: number | null;
      } | null = null;
      if (body.assignmentId) {
        const [row] = await tx
          .select({
            assignmentId: asg.id,
            shiftId: sh.id,
            siteId: sh.siteId,
            status: asg.status,
            startAt: asg.startAt,
            endAt: asg.endAt,
            accuracyThresholdM: schema.sites.accuracyThresholdM,
          })
          .from(asg)
          .innerJoin(sh, eq(sh.id, asg.shiftId))
          .innerJoin(schema.sites, eq(schema.sites.id, sh.siteId))
          .where(
            and(
              eq(asg.id, body.assignmentId),
              eq(asg.guardId, p.userId),
              notInArray(asg.status, [...INACTIVE]),
            ),
          );
        shift = row ?? null;
      }
      if (isClock) {
        if (!shift) reasons.add("NO_SHIFT");
        else {
          const t = trusted.time.getTime();
          const outside =
            body.type === "CLOCK_IN"
              ? t < shift.startAt.getTime() - EARLY_CLOCK_IN_MS || t > shift.endAt.getTime()
              : t < shift.startAt.getTime() || t > shift.endAt.getTime() + LATE_CLOCK_OUT_MS;
          if (outside) reasons.add("OUTSIDE_SHIFT_TIME");
        }
      }

      // ── location (spec §9.1) ──
      let distanceM: number | null = null;
      if (isClock) {
        if (!loc) reasons.add("NO_LOCATION");
        else {
          const threshold =
            shift?.accuracyThresholdM ?? company.settings.verification.accuracyThresholdM;
          if (loc.accuracyM > threshold) reasons.add("POOR_ACCURACY");
          if (shift) {
            const [d] = await tx
              .select({
                d: sql<number>`ST_Distance(${schema.sites.geofence}::geography,
                       ST_SetSRID(ST_MakePoint(${loc.lon}, ${loc.lat}), 4326)::geography)`,
              })
              .from(schema.sites)
              .where(eq(schema.sites.id, shift.siteId));
            distanceM = d ? Number(d.d) : null;
            if (distanceM !== null && distanceM > company.settings.verification.boundaryBufferM)
              reasons.add("OUTSIDE_BOUNDARY");
          }
        }
      }

      // ── selfie + liveness (spec §9.4) ──
      const required = isClock && selfieRequired(company.settings.strictness);
      let selfieKey: string | null = null;
      let livenessResult: "passed" | "failed" | "not_required" | "missing" | null = null;
      if (isClock) {
        if (body.selfie) {
          const keys = selfieKeys(p.tenantId, p.userId, body.selfie.photoId);
          const bytes = await this.storage.get(keys.raw);
          const [reused] = await tx
            .select({ id: ev.id })
            .from(ev)
            .where(eq(ev.selfieKey, keys.final))
            .limit(1);
          if (!bytes) reasons.add("SELFIE_MISSING");
          else if (
            reused ||
            bytes.byteLength > MAX_SELFIE_BYTES ||
            createHash("sha256").update(bytes).digest("hex") !== body.selfie.sha256
          ) {
            reasons.add("SELFIE_MISMATCH");
          } else selfieKey = keys.final;
          livenessResult = body.selfie.passed ? "passed" : "failed";
          if (required && !body.selfie.passed) reasons.add("LIVENESS_FAILED");
          if (!required) {
            // Standard level: a selfie is a bonus, never a reason to flag.
            reasons.delete("SELFIE_MISSING");
            reasons.delete("SELFIE_MISMATCH");
          }
        } else {
          livenessResult = required ? "missing" : "not_required";
          if (required) reasons.add("SELFIE_MISSING");
        }
      }

      const verdict = decide(reasons);
      const inserted = await tx
        .insert(ev)
        .values({
          id: body.id,
          tenantId: p.tenantId,
          guardId: p.userId,
          deviceId: storeDeviceId,
          assignmentId: shift?.assignmentId ?? null,
          shiftId: shift?.shiftId ?? null,
          siteId: shift?.siteId ?? null,
          type: body.type,
          clientTime: new Date(body.clientTime),
          serverReceivedAt: now,
          trustedTime: trusted.time,
          timeSource: trusted.source,
          bootId: body.clock.bootId,
          elapsedMs: body.clock.elapsedMs,
          location: loc ? sql`ST_SetSRID(ST_MakePoint(${loc.lon}, ${loc.lat}), 4326)` : null,
          accuracyM: loc?.accuracyM ?? null,
          fixTime: loc?.fixTime != null ? new Date(loc.fixTime) : null,
          distanceM,
          isMock: loc?.mocked ?? false,
          signatureValid: sigOk,
          wasOffline: body.offline,
          selfieKey,
          selfieSha256: body.selfie?.sha256 ?? null,
          livenessChallenge: body.selfie?.challenge ?? null,
          livenessResult,
          verificationScore: verdict.score,
          verificationReasons: verdict.reasons,
          decision: verdict.decision,
          appVersion: body.appVersion,
          payload: signed.payload,
          signature: signed.signature,
        })
        .onConflictDoNothing()
        .returning({ id: ev.id });
      if (!inserted.length) {
        return { id: body.id, status: "duplicate", reasons: [], trustedTime: null } as EventResult;
      }

      // ── effects ──
      if (shift && verdict.decision !== "rejected") {
        await this.applyToAssignment(tx, body.type, shift, trusted.time, company);
      }
      if (selfieKey) await this.queue.enqueueSelfieStamp(p.tenantId, body.id);
      if (body.type === "SOS") {
        // Safety first: an SOS always reaches people, even if its checks failed (they're recorded).
        await this.notifySos(tx, p, shift?.siteId ?? null);
      }

      return {
        id: body.id,
        status: verdict.decision,
        reasons: verdict.reasons,
        trustedTime: trusted.time.toISOString(),
      } as EventResult;
    });
  }

  private async applyToAssignment(
    tx: Tx,
    type: GuardEventPayloadT["type"],
    shift: { assignmentId: string; status: string; startAt: Date; endAt: Date },
    at: Date,
    company: Company,
  ) {
    const minutes = (ms: number) => Math.max(0, Math.floor(ms / 60_000));
    if (
      type === "CLOCK_IN" &&
      ["scheduled", "confirmed", "late", "no_show"].includes(shift.status)
    ) {
      const lateBy = at.getTime() - shift.startAt.getTime();
      const late = lateBy > company.settings.shiftRules.lateAfterMinutes * 60_000;
      await tx
        .update(asg)
        .set({ status: "on_duty", lateMinutes: late ? minutes(lateBy) : 0 })
        .where(eq(asg.id, shift.assignmentId));
    }
    if (
      type === "CLOCK_OUT" &&
      ["on_duty", "scheduled", "confirmed", "late"].includes(shift.status)
    ) {
      await tx
        .update(asg)
        .set({
          status: "completed",
          earlyLeaveMinutes: minutes(shift.endAt.getTime() - at.getTime()),
        })
        .where(eq(asg.id, shift.assignmentId));
    }
  }

  /** STUB delivery (console push) until Phase 7 alerts/SMS; the event itself is stored for the admin home. */
  private async notifySos(tx: Tx, p: TenantPrincipal, siteId: string | null) {
    const [guard] = await tx
      .select({ homeSiteId: schema.users.homeSiteId, fullName: schema.users.fullName })
      .from(schema.users)
      .where(eq(schema.users.id, p.userId));
    const site = siteId ?? guard?.homeSiteId ?? null;
    const managers = await tx
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(
        and(
          isNull(schema.users.deletedAt),
          eq(schema.users.status, "active"),
          or(
            inArray(schema.users.role, ["OWNER", "ADMIN", "OPS_MANAGER"]),
            site
              ? and(
                  eq(schema.users.role, "SUPERVISOR"),
                  sql`EXISTS (SELECT 1 FROM user_site_scopes s WHERE s.user_id = ${schema.users.id} AND s.site_id = ${site})`,
                )
              : sql`false`,
          ),
        ),
      );
    await this.push.send({
      tenantId: p.tenantId,
      userIds: managers.map((m) => m.id),
      kind: "sos",
      data: { guardId: p.userId, guardName: guard?.fullName ?? "", siteId: site ?? "" },
    });
  }

  // ── selfie upload ───────────────────────────────────────────────────────────────────────────────

  async selfieUploadUrl(p: TenantPrincipal, photoId: string) {
    await this.tenantDb.run(p.tenantId, (tx) => this.sessionDevice(tx, p));
    const keys = selfieKeys(p.tenantId, p.userId, photoId);
    return {
      method: "PUT" as const,
      url: await this.storage.signedPutUrl(keys.raw, 600),
      headers: { "content-type": "image/jpeg" },
      expiresIn: 600,
    };
  }

  // ── what the guard app shows ────────────────────────────────────────────────────────────────────

  async today(p: TenantPrincipal): Promise<GuardToday> {
    const now = new Date();
    const data = await this.tenantDb.run(p.tenantId, async (tx) => {
      await this.sessionDevice(tx, p);
      const company = await this.company(tx);
      const [guard] = await tx
        .select({
          id: schema.users.id,
          fullName: schema.users.fullName,
          preferredLanguage: schema.users.preferredLanguage,
        })
        .from(schema.users)
        .where(eq(schema.users.id, p.userId));
      const rows = await tx
        .select({
          assignmentId: asg.id,
          shiftId: sh.id,
          status: asg.status,
          startAt: asg.startAt,
          endAt: asg.endAt,
          isSecondary: asg.isSecondary,
          siteId: schema.sites.id,
          siteName: schema.sites.name,
          address: schema.sites.address,
          timezone: schema.sites.timezone,
          accuracyThresholdM: schema.sites.accuracyThresholdM,
          boundary: sql<GeoPolygon>`ST_AsGeoJSON(${schema.sites.geofence}, 7)::json`,
          center: sql<{ coordinates: Position }>`ST_AsGeoJSON(${schema.sites.center}, 7)::json`,
          postId: schema.posts.id,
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
            notInArray(asg.status, [...INACTIVE, "completed", "on_leave"]),
            gte(asg.endAt, new Date(now.getTime() - LATE_CLOCK_OUT_MS)),
            lt(asg.startAt, new Date(now.getTime() + 36 * 3600_000)),
          ),
        )
        .orderBy(asc(asg.startAt))
        .limit(10);
      const ids = rows.map((r) => r.assignmentId);
      const clocks = ids.length
        ? await tx
            .select({ assignmentId: ev.assignmentId, type: ev.type, at: ev.trustedTime })
            .from(ev)
            .where(
              and(
                inArray(ev.assignmentId, ids),
                inArray(ev.type, ["CLOCK_IN", "CLOCK_OUT"]),
                notInArray(ev.decision, ["rejected"]),
              ),
            )
            .orderBy(asc(ev.trustedTime))
        : [];
      return { company, guard, rows, clocks };
    });

    const { company, rows, clocks } = data;
    const cards: GuardShiftCard[] = rows.map((r) => {
      const mine = clocks.filter((c) => c.assignmentId === r.assignmentId);
      return {
        assignmentId: r.assignmentId,
        shiftId: r.shiftId,
        status: r.status,
        startAt: r.startAt.toISOString(),
        endAt: r.endAt.toISOString(),
        isSecondary: r.isSecondary,
        site: {
          id: r.siteId,
          name: r.siteName,
          address: r.address,
          timezone: r.timezone,
          boundary: r.boundary,
          center: r.center.coordinates,
          accuracyThresholdM:
            r.accuracyThresholdM ?? company.settings.verification.accuracyThresholdM,
        },
        post: r.postId ? { id: r.postId, name: r.postName!, instructions: r.instructions } : null,
        clockedInAt: mine.find((c) => c.type === "CLOCK_IN")?.at.toISOString() ?? null,
        clockedOutAt: mine.findLast((c) => c.type === "CLOCK_OUT")?.at.toISOString() ?? null,
      };
    });
    // The shift to act on: the one on duty, else the first that hasn't ended. After clocking out of
    // shift A, shift B becomes current automatically (double shifts, spec §12.1).
    const current =
      cards.find((c) => c.status === "on_duty") ??
      cards.find((c) => new Date(c.endAt) > now) ??
      null;
    const logoKey = company.branding?.logoKey;
    const logoUrl = logoKey?.startsWith(`${tenantKey(p.tenantId)}/`)
      ? await this.storage.signedUrl(logoKey, 3600).catch(() => null)
      : null;
    return {
      serverTime: now.toISOString(),
      company: {
        name: company.name,
        logoUrl,
        primaryColor: company.branding?.primaryColor ?? null,
      },
      guard: data.guard!,
      strictness: company.settings.strictness,
      selfieRequired: selfieRequired(company.settings.strictness),
      boundaryBufferM: company.settings.verification.boundaryBufferM,
      current,
      next: cards.filter((c) => c !== current && new Date(c.endAt) > now),
      minAppVersion: this.env.MIN_GUARD_APP_VERSION,
    };
  }

  /** Help tab: the supervisor of the guard's main site, else the company help number (D-032). */
  help(p: TenantPrincipal): Promise<GuardHelp> {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const company = await this.company(tx);
      const [guard] = await tx
        .select({ homeSiteId: schema.users.homeSiteId })
        .from(schema.users)
        .where(eq(schema.users.id, p.userId));
      let supervisor: GuardHelp["supervisor"] = null;
      if (guard?.homeSiteId) {
        const [s] = await tx
          .select({ name: schema.users.fullName, phone: schema.users.phone })
          .from(schema.userSiteScopes)
          .innerJoin(schema.users, eq(schema.users.id, schema.userSiteScopes.userId))
          .where(
            and(
              eq(schema.userSiteScopes.siteId, guard.homeSiteId),
              eq(schema.users.role, "SUPERVISOR"),
              eq(schema.users.status, "active"),
              isNull(schema.users.deletedAt),
              sql`${schema.users.phone} IS NOT NULL`,
            ),
          )
          .orderBy(asc(schema.users.fullName))
          .limit(1);
        if (s?.phone) supervisor = { name: s.name, phone: s.phone };
      }
      return { supervisor, companyPhone: company.settings.attendance.helpPhone };
    });
  }

  // ── what the admin app shows ────────────────────────────────────────────────────────────────────

  /** A guard's clock-ins, newest first, with the selfie (if still kept) and every reason. */
  forGuard(p: TenantPrincipal, guardId: string, before?: Date) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const ids = await this.scope.siteIds(tx, p);
      const [g] = await tx
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(
          and(
            eq(schema.users.id, guardId),
            eq(schema.users.role, "GUARD"),
            this.scope.staffCondition(ids),
          ),
        );
      if (!g) throw new AppProblem("NOT_FOUND");
      const company = await this.company(tx);
      const rows = await tx
        .select({
          id: ev.id,
          type: ev.type,
          trustedTime: ev.trustedTime,
          timeSource: ev.timeSource,
          serverReceivedAt: ev.serverReceivedAt,
          siteId: ev.siteId,
          siteName: schema.sites.name,
          location: sql<{ coordinates: Position } | null>`ST_AsGeoJSON(${ev.location}, 7)::json`,
          accuracyM: ev.accuracyM,
          distanceM: ev.distanceM,
          wasOffline: ev.wasOffline,
          selfieKey: ev.selfieKey,
          livenessResult: ev.livenessResult,
          livenessChallenge: ev.livenessChallenge,
          decision: ev.decision,
          score: ev.verificationScore,
          reasons: ev.verificationReasons,
        })
        .from(ev)
        .leftJoin(schema.sites, eq(schema.sites.id, ev.siteId))
        .where(
          and(
            eq(ev.guardId, guardId),
            before ? lt(ev.trustedTime, before) : undefined,
            this.scope.siteCondition(ev.siteId, ids),
          ),
        )
        .orderBy(desc(ev.trustedTime))
        .limit(50);
      const keepFrom = Date.now() - company.settings.attendance.selfieRetentionDays * 86_400_000;
      const items = await Promise.all(
        rows.map(async ({ selfieKey, location, ...r }) => {
          const kept = !!selfieKey && r.serverReceivedAt.getTime() >= keepFrom;
          return {
            ...r,
            location: location?.coordinates ?? null,
            selfie: selfieKey
              ? kept && selfieKey.startsWith(`${tenantKey(p.tenantId)}/`)
                ? { status: "kept" as const, url: await this.storage.signedUrl(selfieKey, 600) }
                : { status: "deleted" as const, url: null }
              : null,
          };
        }),
      );
      return {
        items,
        nextBefore: rows.length === 50 ? rows.at(-1)!.trustedTime.toISOString() : null,
      };
    });
  }

  /** SOS in the last `hours`, newest first, for the admin home (site-scoped for supervisors). */
  recentSos(p: TenantPrincipal, hours: number) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const ids = await this.scope.siteIds(tx, p);
      return tx
        .select({
          id: ev.id,
          at: ev.trustedTime,
          receivedAt: ev.serverReceivedAt,
          guardId: ev.guardId,
          guardName: schema.users.fullName,
          guardPhone: schema.users.phone,
          siteName: schema.sites.name,
          location: sql<{ coordinates: Position } | null>`ST_AsGeoJSON(${ev.location}, 7)::json`,
          accuracyM: ev.accuracyM,
          decision: ev.decision,
        })
        .from(ev)
        .innerJoin(schema.users, eq(schema.users.id, ev.guardId))
        .leftJoin(schema.sites, eq(schema.sites.id, ev.siteId))
        .where(
          and(
            eq(ev.type, "SOS"),
            gte(ev.serverReceivedAt, new Date(Date.now() - hours * 3600_000)),
            ids === null
              ? undefined
              : ids.length
                ? or(inArray(ev.siteId, ids), inArray(schema.users.homeSiteId, ids))
                : sql`false`,
          ),
        )
        .orderBy(desc(ev.serverReceivedAt))
        .limit(20)
        .then((rows) => rows.map((r) => ({ ...r, location: r.location?.coordinates ?? null })));
    });
  }
}
