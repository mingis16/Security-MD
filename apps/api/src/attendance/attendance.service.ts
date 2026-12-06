import { createHash, randomInt } from "node:crypto";
import { Inject, Injectable, Logger } from "@nestjs/common";
import {
  closeAlerts,
  faceKey,
  guardSosState,
  newId,
  patrolMediaKeys,
  raiseFakeGps,
  raiseSos,
  schema,
  selfieKeys,
  type Tx,
  wellnessAnswered,
} from "@guardops/db";
import {
  CHECKPOINT_QR_PREFIX,
  type ClockBatchRequest,
  type ClockBatchResponse,
  clockTampered,
  computeTrustedTime,
  type EventResult,
  type GeoPolygon,
  type GuardEventPayload as GuardEventPayloadT,
  GuardEventPayload,
  type GuardHelp,
  type GuardPatrolInfo,
  type GuardShiftCard,
  type GuardToday,
  impossibleTravel,
  locationReasons,
  MAX_SELFIE_BYTES,
  type Position,
  sampledForReview,
  TenantSettings,
  type TimeAnchor,
  type VerificationReason,
} from "@guardops/shared";
import { and, asc, desc, eq, gte, inArray, isNull, lt, notInArray, or, sql } from "drizzle-orm";
import type { RequestCtx, TenantPrincipal } from "../auth/principal.js";
import { AuditService } from "../audit/audit.service.js";
import { AppProblem } from "../common/problem.filter.js";
import { ENV, type Env } from "../config/env.js";
import { siteOrHome } from "../notify/managers.js";
import { JobQueue } from "../queue/job-queue.js";
import { Storage, tenantKey } from "../storage/storage.js";
import { SiteScope } from "../tenancy/site-scope.service.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import { PatrolsService } from "../patrols/patrols.service.js";
import { TrackingService } from "../tracking/tracking.service.js";
import { CorrectionsService } from "./corrections.service.js";
import { decide, parseDeviceKey, qrRequired, selfieRequired, signatureValid } from "./verify.js";

const ev = schema.attendanceEvents;
const asg = schema.shiftAssignments;
const sh = schema.shifts;
const INACTIVE = ["cancelled", "replaced"] as const;
/** Clocking in up to this long before the shift starts is normal (arriving early). */
const EARLY_CLOCK_IN_MS = 60 * 60_000;
/** Clocking out this long after the shift ended still counts as for that shift. */
const LATE_CLOCK_OUT_MS = 6 * 3600_000;
/** Impossible travel compares with the guard's nearest known point within this window. */
const TRAVEL_WINDOW_MS = 12 * 3600_000;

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
    private readonly scope: SiteScope,
    private readonly corrections: CorrectionsService,
    private readonly patrols: PatrolsService,
    private readonly audit: AuditService,
    private readonly tracking: TrackingService,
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
      // Jobs the event asks for, queued only after its transaction committed (the worker must see it).
      const after: (() => Promise<void>)[] = [];
      try {
        results.push(
          await this.ingestOne(p, signed, { now, batch, company, sessionDeviceId, anchors, after }),
        );
        for (const job of after)
          await job().catch((err: unknown) =>
            this.logger.error({ err, tenantId: p.tenantId }, "follow-up job not queued"),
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
      after: (() => Promise<void>)[];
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
    // Device integrity (spec §9.3; D-040 lenient): only a verified FAILED verdict rejects. "Could not
    // check" (no Google set up, no Play services, offline) is recorded on the event, never flagged.
    const integrityVerdict = device?.attestationStatus ?? "unchecked";
    if (integrityVerdict === "failed") reasons.add("INTEGRITY_FAILED");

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
    // A fake GPS app is always a hard reject (spec §9.2), for every event type.
    if (loc?.mocked) reasons.add("MOCK_LOCATION");
    const isClock = body.type === "CLOCK_IN" || body.type === "CLOCK_OUT";
    // A presence check answer (Phase 6, spec §9.7) is checked like a clock-in: place + photo.
    const isPresence = body.type === "PRESENCE_CHECK";
    const needsProof = isClock || isPresence;

    // Patrol ticks (Phase 5) share the checks above, then go to the patrol tables.
    if (body.type === "PATROL") {
      return this.tenantDb.run(p.tenantId, (tx) =>
        this.patrols.ingestTick(tx, p.tenantId, p.userId, {
          body,
          signed,
          reasons,
          trusted,
          now,
          deviceId: storeDeviceId,
          company,
        }),
      );
    }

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
      if (isPresence && !shift) reasons.add("NO_SHIFT");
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

      // ── location + post QR (spec §9.1, §9.6) ──
      let distanceM: number | null = null;
      if (loc && shift) {
        const [d] = await tx
          .select({
            d: sql<number>`ST_Distance(${schema.sites.geofence}::geography,
                   ST_SetSRID(ST_MakePoint(${loc.lon}, ${loc.lat}), 4326)::geography)`,
          })
          .from(schema.sites)
          .where(eq(schema.sites.id, shift.siteId));
        distanceM = d ? Number(d.d) : null;
      }
      const qr = body.qr ? await this.lookupQr(tx, body.qr.code, shift?.siteId ?? null) : null;
      const accuracyThresholdM =
        shift?.accuracyThresholdM ?? company.settings.verification.accuracyThresholdM;
      if (needsProof) {
        for (const r of locationReasons({
          location: loc,
          distanceM,
          accuracyThresholdM,
          boundaryBufferM: company.settings.verification.boundaryBufferM,
          qr: qr?.result ?? null,
          qrRequired: qrRequired(company.settings.strictness),
        }))
          reasons.add(r);
      }

      // ── impossible travel (spec §9.1): nearest known point of this guard within 12 h ──
      if (loc && isClock) {
        const t = trusted.time;
        const [prev] = await tx
          .select({
            accuracyM: ev.accuracyM,
            trustedTime: ev.trustedTime,
            d: sql<number>`ST_Distance(${ev.location}::geography,
                   ST_SetSRID(ST_MakePoint(${loc.lon}, ${loc.lat}), 4326)::geography)`,
          })
          .from(ev)
          .where(
            and(
              eq(ev.guardId, p.userId),
              sql`${ev.location} IS NOT NULL`,
              sql`${ev.decision} <> 'rejected'`,
              gte(ev.trustedTime, new Date(t.getTime() - TRAVEL_WINDOW_MS)),
              lt(ev.trustedTime, new Date(t.getTime() + TRAVEL_WINDOW_MS)),
            ),
          )
          .orderBy(
            sql`abs(extract(epoch from (${ev.trustedTime} - ${t.toISOString()}::timestamptz)))`,
          )
          .limit(1);
        if (
          prev &&
          impossibleTravel({
            distanceM: Number(prev.d),
            accuracyM: loc.accuracyM,
            previousAccuracyM: prev.accuracyM ?? 0,
            seconds: (t.getTime() - prev.trustedTime.getTime()) / 1000,
            maxSpeedKmh: company.settings.verification.maxSpeedKmh,
          })
        )
          reasons.add("IMPOSSIBLE_TRAVEL");
      }

      // ── selfie + liveness (spec §9.4) ──
      // A QR-based clock-in always needs the selfie (spec §9.6), whatever the strictness; a presence
      // check is "tap and take a photo", so it always needs one too.
      const required =
        isPresence || (isClock && (selfieRequired(company.settings.strictness) || !!body.qr));
      let selfieKey: string | null = null;
      let livenessResult: "passed" | "failed" | "not_required" | "missing" | null = null;
      if (needsProof) {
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
      // Random check (spec §9.4): some clean clock-ins also go to a person, unpredictably.
      const sampled =
        isClock &&
        verdict.decision === "accepted" &&
        sampledForReview(company.settings.attendance.reviewSamplePercent, randomInt(10_000));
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
          // PATROL never gets here: it returned to the patrol path above.
          type: body.type as Exclude<typeof body.type, "PATROL">,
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
          integrityVerdict,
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
          sampled,
          qrCheckpointId: qr?.checkpointId ?? null,
          qrResult: qr?.result ?? null,
        })
        .onConflictDoNothing()
        .returning({ id: ev.id });
      if (!inserted.length) {
        return { id: body.id, status: "duplicate", reasons: [], trustedTime: null } as EventResult;
      }

      // ── effects ──
      // The shift's status and minutes late/early always come from the final times (events +
      // reviews + corrections), never from one event on its own.
      if (shift && isClock)
        await this.corrections.recompute(tx, shift.assignmentId, company.settings);
      // Phase 7: a clock-in ends "late" / "absent" (and their ladders) at once.
      if (shift && body.type === "CLOCK_IN" && verdict.decision !== "rejected")
        await closeAlerts(
          tx,
          { assignmentId: shift.assignmentId, kinds: ["late", "absent"] },
          now,
          "clocked_in",
        );
      if (shift && body.type === "CLOCK_OUT" && verdict.decision !== "rejected")
        await closeAlerts(
          tx,
          { assignmentId: shift.assignmentId, kinds: ["wellness_missed"] },
          now,
          "clocked_out",
        );
      if (body.type === "WELLNESS_ACK" && shift && verdict.decision !== "rejected")
        await wellnessAnswered(tx, shift.assignmentId, trusted.time, now);
      if (reasons.has("MOCK_LOCATION")) await this.raiseMockLocation(tx, p, shift);
      if (selfieKey) await this.queue.enqueueSelfieStamp(p.tenantId, body.id);
      if (body.type === "SOS") {
        // Safety first: an SOS always reaches people, even if its checks failed (they're recorded).
        const sos = await raiseSos(
          tx,
          p.tenantId,
          {
            guardId: p.userId,
            siteId: await this.siteOrHome(tx, p, shift?.siteId ?? null),
            assignmentId: shift?.assignmentId ?? null,
            eventId: body.id,
          },
          now,
        );
        // The ladder's first step runs at once (not at the next minute tick).
        if (sos.created)
          c.after.push(() =>
            this.queue.enqueueNotify(
              { type: "alert_now", tenantId: p.tenantId, alertId: sos.alertId },
              `sos-${sos.alertId}`,
            ),
          );
        // The map shows the guard red at once (spec §12.2).
        if (shift)
          this.tracking.emit(p.tenantId, [
            {
              guardId: p.userId,
              assignmentId: shift.assignmentId,
              siteId: shift.siteId,
              sosAt: trusted.time.toISOString(),
            },
          ]);
      }
      if (isPresence && shift && body.presence && verdict.decision !== "rejected") {
        await this.tracking.answerPresence(
          tx,
          {
            tenantId: p.tenantId,
            assignmentId: shift.assignmentId,
            guardId: p.userId,
            siteId: shift.siteId,
          },
          {
            checkId: body.presence.checkId,
            eventId: body.id,
            at: trusted.time,
            decision: verdict.decision,
          },
        );
      }

      return {
        id: body.id,
        status: verdict.decision,
        reasons: verdict.reasons,
        trustedTime: trusted.time.toISOString(),
      } as EventResult;
    });
  }

  /**
   * The post QR poster (spec §9.6): its code is a random tag id printed on the poster. Unknown or
   * deleted ⇒ invalid; a poster of another site ⇒ wrong_site.
   */
  private async lookupQr(
    tx: Tx,
    code: string,
    siteId: string | null,
  ): Promise<{ result: "valid" | "invalid" | "wrong_site"; checkpointId: string | null }> {
    if (!code.startsWith(CHECKPOINT_QR_PREFIX)) return { result: "invalid", checkpointId: null };
    const tagUid = code.slice(CHECKPOINT_QR_PREFIX.length);
    const [cp] = await tx
      .select({ id: schema.checkpoints.id, siteId: schema.posts.siteId })
      .from(schema.checkpoints)
      .innerJoin(schema.posts, eq(schema.posts.id, schema.checkpoints.postId))
      .where(
        and(
          eq(schema.checkpoints.tagUid, tagUid),
          isNull(schema.checkpoints.deletedAt),
          isNull(schema.posts.deletedAt),
        ),
      )
      .limit(1);
    if (!cp) return { result: "invalid", checkpointId: null };
    if (siteId && cp.siteId !== siteId) return { result: "wrong_site", checkpointId: cp.id };
    return { result: "valid", checkpointId: cp.id };
  }

  /** A fake GPS app was used (spec §9.2): block (done by the verdict), log, and raise an alert. */
  private async raiseMockLocation(
    tx: Tx,
    p: TenantPrincipal,
    shift: { assignmentId: string; siteId: string } | null,
  ) {
    this.logger.warn(
      { tenantId: p.tenantId, guardId: p.userId, siteId: shift?.siteId ?? null },
      "fake GPS detected",
    );
    await raiseFakeGps(
      tx,
      p.tenantId,
      {
        guardId: p.userId,
        siteId: await this.siteOrHome(tx, p, shift?.siteId ?? null),
        assignmentId: shift?.assignmentId ?? null,
        source: "clock",
      },
      new Date(),
    );
  }

  private siteOrHome(tx: Tx, p: TenantPrincipal, siteId: string | null) {
    return siteOrHome(tx, p.userId, siteId);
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

  /** A short-lived link to upload one patrol voice note (m4a, ≤ 30 s, ≤ 600 KB — spec §10.3). */
  async voiceUploadUrl(p: TenantPrincipal, voiceId: string) {
    await this.tenantDb.run(p.tenantId, (tx) => this.sessionDevice(tx, p));
    return {
      method: "PUT" as const,
      url: await this.storage.signedPutUrl(
        patrolMediaKeys(p.tenantId, p.userId, voiceId).voice,
        600,
      ),
      headers: { "content-type": "audio/mp4" },
      expiresIn: 600,
    };
  }

  /**
   * POST /v1/me/reference-photo — the guard's registered face photo (D-041), uploaded first through
   * POST /v1/me/selfies. It waits for a manager in "Needs checking"; the worker cleans it meanwhile.
   */
  async submitReferencePhoto(
    p: TenantPrincipal,
    photo: { photoId: string; sha256: string },
    ctx: RequestCtx,
  ) {
    const keys = selfieKeys(p.tenantId, p.userId, photo.photoId);
    const bytes = await this.storage.get(keys.raw);
    if (!bytes) throw new AppProblem("VALIDATION_FAILED", "The photo did not arrive. Try again.");
    if (
      bytes.byteLength > MAX_SELFIE_BYTES ||
      createHash("sha256").update(bytes).digest("hex") !== photo.sha256
    )
      throw new AppProblem("VALIDATION_FAILED", "The photo was damaged on the way. Try again.");
    const key = faceKey(p.tenantId, p.userId, photo.photoId);
    const old = await this.tenantDb.run(p.tenantId, async (tx) => {
      await this.sessionDevice(tx, p);
      const [u] = await tx
        .select({ pending: schema.users.pendingReferencePhotoKey })
        .from(schema.users)
        .where(eq(schema.users.id, p.userId));
      // A photo id is used once: refuse re-sending the same photo as a "new" one.
      const [used] = await tx
        .select({ id: ev.id })
        .from(ev)
        .where(eq(ev.selfieKey, keys.final))
        .limit(1);
      if (used) throw new AppProblem("CONFLICT", "Take a new photo");
      await tx
        .update(schema.users)
        .set({
          pendingReferencePhotoKey: key,
          referencePhotoStatus: "pending",
          referencePhotoUpdatedAt: new Date(),
        })
        .where(eq(schema.users.id, p.userId));
      await this.audit.record(tx, {
        tenantId: p.tenantId,
        actor: { type: "user", id: p.userId },
        action: "staff.reference_photo_sent",
        targetType: "user",
        targetId: p.userId,
        ctx,
      });
      return u?.pending && u.pending !== key ? u.pending : null;
    });
    await this.queue.enqueueReferencePhoto({
      tenantId: p.tenantId,
      guardId: p.userId,
      photoId: photo.photoId,
      sha256: photo.sha256,
    });
    // A photo sent earlier and never checked is replaced by this one.
    if (old) await this.storage.delete(old).catch(() => undefined);
    return { status: "pending" as const };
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
          referencePhotoStatus: schema.users.referencePhotoStatus,
          photoConsentVersion: schema.users.photoConsentVersion,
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
      // Patrol progress for each card (spec §10.6): from the shift's patrol_status row, or the plan.
      const patrols = new Map<string, GuardPatrolInfo | null>();
      for (const r of rows) {
        const clockIn = clocks.find(
          (c) => c.assignmentId === r.assignmentId && c.type === "CLOCK_IN",
        );
        patrols.set(
          r.assignmentId,
          await this.patrols.guardInfo(tx, company.settings, {
            assignmentId: r.assignmentId,
            siteId: r.siteId,
            postId: r.postId,
            startAt: r.startAt,
            endAt: r.endAt,
            clockedInAt: clockIn?.at ?? null,
          }),
        );
      }
      const consentVersion = await this.tracking.consentVersion(tx, p.userId);
      const [lost] = await tx
        .select({ id: schema.presenceEvents.id })
        .from(schema.presenceEvents)
        .where(
          and(
            eq(schema.presenceEvents.guardId, p.userId),
            eq(schema.presenceEvents.type, "TRACKING_LOST"),
            gte(schema.presenceEvents.at, new Date(now.getTime() - 3 * 86_400_000)),
          ),
        )
        .limit(1);
      const [presence] = await tx
        .select({
          assignmentId: schema.shiftPresence.assignmentId,
          lastAt: sql<Date>`coalesce(${schema.shiftPresence.wellnessLastAt}, ${schema.shiftPresence.clockedInAt})`,
        })
        .from(schema.shiftPresence)
        .where(
          and(
            eq(schema.shiftPresence.guardId, p.userId),
            isNull(schema.shiftPresence.clockedOutAt),
          ),
        )
        .limit(1);
      const sos = await guardSosState(tx, p.userId, now);
      return {
        company,
        guard,
        rows,
        clocks,
        patrols,
        consentVersion,
        lostRecently: !!lost,
        presence: presence ?? null,
        sos,
      };
    });

    const { company, rows, clocks, patrols } = data;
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
        patrol: patrols.get(r.assignmentId) ?? null,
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
      guard: {
        id: data.guard!.id,
        fullName: data.guard!.fullName,
        preferredLanguage: data.guard!.preferredLanguage,
      },
      strictness: company.settings.strictness,
      selfieRequired: selfieRequired(company.settings.strictness),
      qrRequired: qrRequired(company.settings.strictness),
      referencePhoto: data.guard!.referencePhotoStatus,
      boundaryBufferM: company.settings.verification.boundaryBufferM,
      current,
      next: cards.filter((c) => c !== current && new Date(c.endAt) > now),
      minAppVersion: this.env.MIN_GUARD_APP_VERSION,
      tracking: {
        enabled: company.settings.tracking.enabled,
        uploadEverySeconds: company.settings.tracking.uploadEverySeconds,
        warnOutside: company.settings.tracking.warnGuardOutside,
        graceMinutes: company.settings.shiftRules.leaveSiteGraceMinutes,
        consentVersion: data.consentVersion,
        lostRecently: data.lostRecently,
      },
      photoConsentVersion: data.guard!.photoConsentVersion ?? null,
      // Phase 7: "Are you safe?" checks while on duty (only when the company turned them on).
      wellness:
        company.settings.alerts.wellness.enabled && data.presence
          ? {
              everyMinutes: company.settings.alerts.wellness.everyMinutes,
              answerMinutes: company.settings.alerts.wellness.answerMinutes,
              lastAt: data.presence.lastAt ? new Date(data.presence.lastAt).toISOString() : null,
            }
          : null,
      sos: data.sos,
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
          assignmentId: ev.assignmentId,
          sampled: ev.sampled,
          qrResult: ev.qrResult,
          review: sql<"approved" | "rejected" | null>`(SELECT r.outcome FROM attendance_reviews r
            WHERE r.event_id = ${ev.id} ORDER BY r.created_at DESC LIMIT 1)`,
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
