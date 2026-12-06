import { randomInt } from "node:crypto";
import { Inject, Injectable, Logger } from "@nestjs/common";
import { newId, schema, type Tx } from "@guardops/db";
import {
  type EffectiveAttendance,
  liveHashKey,
  type LiveDelta,
  nextPresenceCheck,
  PING_STREAM_KEY,
  type PingBatchRequest,
  type PingBatchResponse,
  PingBatchPayload,
  pingTime,
  type PingStreamEntry,
  planPresenceChecks,
  PRESENCE_DUE_KEY,
  type TenantSettings,
  TenantSettings as TenantSettingsSchema,
  PHOTO_CONSENT_VERSION,
  TRACKING_CONSENT_VERSION,
  type TrackingState,
  type ZoneState,
} from "@guardops/shared";
import { and, eq, sql } from "drizzle-orm";
import type { Redis } from "ioredis";
import type { RequestCtx, TenantPrincipal } from "../auth/principal.js";
import { AuditService } from "../audit/audit.service.js";
import { RateLimitService } from "../auth/rate-limit.service.js";
import { parseDeviceKey, signatureValid } from "../attendance/verify.js";
import { AppProblem } from "../common/problem.filter.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import { LiveHub } from "./live-hub.js";
import { LIVE_REDIS } from "./live-redis.js";

const sp = schema.shiftPresence;
/** A batch id is remembered this long, so a phone re-sending it gets "duplicate". */
const BATCH_MEMORY_S = 3 * 86_400;
/** The stream is trimmed to roughly this many batches (the worker reads within seconds). */
const STREAM_MAX = 1_000_000;
/** Batches per phone per minute (a phone sends one every 1–5 min; the rest is a bug or abuse). */
const BATCHES_PER_MINUTE = 30;

export interface ShiftForTracking {
  id: string;
  tenantId: string;
  guardId: string;
  siteId: string;
  startAt: Date;
  endAt: Date;
}

/**
 * Live tracking on the API side (spec §9.7, §12.1, §15):
 * - `ingest`: the phone's signed point batches → checked, dated, pushed to the Redis Stream (fast 200);
 *   the worker stores them and moves the live picture.
 * - `sync`: the shift's tracking row follows the final clock times (made at clock-in, closed at
 *   clock-out, removed if the clock-in is refused or corrected away).
 * - `answerPresence`: a guard answered a random "Are you there?" check.
 */
@Injectable()
export class TrackingService {
  private readonly logger = new Logger("Tracking");

  constructor(
    @Inject(LIVE_REDIS) private readonly redis: Redis,
    private readonly tenantDb: TenantDb,
    private readonly rate: RateLimitService,
    private readonly hub: LiveHub,
    private readonly audit: AuditService,
  ) {}

  // ── the phone's point batches ───────────────────────────────────────────────────────────────────

  async ingest(p: TenantPrincipal, req: PingBatchRequest): Promise<PingBatchResponse> {
    await this.rate.hit("pings", p.sessionId, BATCHES_PER_MINUTE);
    let body: PingBatchPayload;
    try {
      body = PingBatchPayload.parse(JSON.parse(req.payload));
    } catch {
      throw new AppProblem("VALIDATION_FAILED", "The location batch is not readable");
    }
    const now = new Date();
    const ctx = await this.tenantDb.run(p.tenantId, async (tx) => {
      const [s] = await tx
        .select({
          deviceId: schema.sessions.deviceId,
          revokedAt: schema.sessions.revokedAt,
          expiresAt: schema.sessions.expiresAt,
        })
        .from(schema.sessions)
        .where(eq(schema.sessions.id, p.sessionId));
      if (!s || s.revokedAt || s.expiresAt < now) throw new AppProblem("UNAUTHENTICATED");
      // Points are only accepted from the phone this session belongs to, signed by its own key.
      if (!s.deviceId || s.deviceId !== body.deviceId)
        throw new AppProblem("FORBIDDEN", "Use the guard app on your own phone");
      const [d] = await tx
        .select({ publicKey: schema.devices.publicKey, revokedAt: schema.devices.revokedAt })
        .from(schema.devices)
        .where(and(eq(schema.devices.id, body.deviceId), eq(schema.devices.userId, p.userId)));
      const key = d?.publicKey && !d.revokedAt ? parseDeviceKey(d.publicKey) : null;
      if (!key || !signatureValid(key, req.payload, req.signature))
        throw new AppProblem("FORBIDDEN", "This phone is not linked to you");

      const [t] = await tx.select({ settings: schema.tenants.settings }).from(schema.tenants);
      const settings = TenantSettingsSchema.parse(t?.settings ?? {});
      const [u] = await tx
        .select({ consent: schema.users.trackingConsentVersion })
        .from(schema.users)
        .where(eq(schema.users.id, p.userId));
      const [row] = await tx
        .select({
          siteId: sp.siteId,
          clockedInAt: sp.clockedInAt,
          clockedOutAt: sp.clockedOutAt,
          checkId: sp.presenceCheckId,
          dueBy: sp.presenceDueBy,
        })
        .from(sp)
        .where(and(eq(sp.assignmentId, body.assignmentId), eq(sp.guardId, p.userId)));

      // The monotonic clock "right now" for this boot, and the anchor of the boot the points are from.
      await tx
        .insert(schema.deviceTimeAnchors)
        .values({
          id: newId(),
          tenantId: p.tenantId,
          deviceId: body.deviceId,
          bootId: body.clock.bootId,
          elapsedMs: body.clock.elapsedMs,
          serverTime: now,
        })
        .onConflictDoUpdate({
          target: [
            schema.deviceTimeAnchors.tenantId,
            schema.deviceTimeAnchors.deviceId,
            schema.deviceTimeAnchors.bootId,
          ],
          set: { elapsedMs: body.clock.elapsedMs, serverTime: now },
        });
      const [anchor] =
        body.bootId === body.clock.bootId
          ? []
          : await tx
              .select()
              .from(schema.deviceTimeAnchors)
              .where(
                and(
                  eq(schema.deviceTimeAnchors.deviceId, body.deviceId),
                  eq(schema.deviceTimeAnchors.bootId, body.bootId),
                ),
              );
      return { settings, consent: u?.consent ?? null, row: row ?? null, anchor: anchor ?? null };
    });

    const upload = ctx.settings.tracking.uploadEverySeconds;
    const answer = (status: PingBatchResponse["status"], accepted = 0): PingBatchResponse => ({
      status,
      accepted,
      serverTime: now.toISOString(),
      uploadEverySeconds: upload,
      presenceCheck:
        status !== "stopped" && ctx.row?.checkId && ctx.row.dueBy
          ? { id: ctx.row.checkId, dueBy: ctx.row.dueBy.toISOString() }
          : null,
    });
    // Off duty, tracking switched off, or no consent: the app must stop (spec §16, server-enforced).
    if (
      !ctx.row ||
      ctx.row.clockedOutAt ||
      !ctx.settings.tracking.enabled ||
      (ctx.consent ?? 0) < TRACKING_CONSENT_VERSION
    )
      return answer("stopped");

    const points = body.points
      .map((pt, seq) => ({
        pt,
        seq,
        t: pingTime({
          now,
          clock: body.clock,
          bootId: body.bootId,
          elapsedMs: pt.elapsedMs,
          anchor: ctx.anchor
            ? {
                bootId: ctx.anchor.bootId,
                elapsedMs: ctx.anchor.elapsedMs,
                serverTime: ctx.anchor.serverTime,
              }
            : null,
        }),
      }))
      .filter((x): x is typeof x & { t: Date } => !!x.t && x.t >= ctx.row!.clockedInAt);

    const fresh = await this.redis.set(
      `guardops:pingbatch:${body.id}`,
      "1",
      "EX",
      BATCH_MEMORY_S,
      "NX",
    );
    if (fresh !== "OK") return answer("duplicate");
    if (!points.length) return answer("accepted", 0);
    const entry: PingStreamEntry = {
      tenantId: p.tenantId,
      guardId: p.userId,
      assignmentId: body.assignmentId,
      siteId: ctx.row.siteId,
      batchId: body.id,
      acceptedAt: now.toISOString(),
      points: points.map(({ pt, seq, t }) => ({
        seq,
        t: t.toISOString(),
        lat: pt.lat,
        lon: pt.lon,
        acc: pt.accuracyM,
        speed: pt.speed,
        battery: pt.battery,
        mock: pt.mocked,
      })),
    };
    try {
      await this.redis.xadd(
        PING_STREAM_KEY,
        "MAXLEN",
        "~",
        STREAM_MAX,
        "*",
        "b",
        JSON.stringify(entry),
      );
    } catch (err) {
      // Forget the batch id so the phone's retry is taken in.
      await this.redis.del(`guardops:pingbatch:${body.id}`).catch(() => undefined);
      this.logger.error({ err, tenantId: p.tenantId }, "location stream unavailable");
      throw new AppProblem("SERVICE_UNAVAILABLE", "Try again in a minute");
    }
    return answer("accepted", points.length);
  }

  // ── the shift's tracking row follows the clock times ────────────────────────────────────────────

  async sync(
    tx: Tx,
    a: ShiftForTracking,
    effective: EffectiveAttendance,
    settings: TenantSettings,
  ): Promise<void> {
    const clockIn = effective.clockIn?.time ?? null;
    const clockOut = effective.clockOut?.time ?? null;
    const [row] = await tx.select().from(sp).where(eq(sp.assignmentId, a.id));
    const member = `${a.tenantId}:${a.id}`;
    if (!clockIn) {
      // The clock-in was refused or corrected away: nothing to track.
      if (row) {
        await tx.delete(sp).where(eq(sp.assignmentId, a.id));
        await this.forget(a, member);
        this.hub.emitDeltas(a.tenantId, [
          {
            guardId: a.guardId,
            assignmentId: a.id,
            siteId: a.siteId,
            clockedInAt: null,
            clockedOutAt: null,
          },
        ]);
      }
      return;
    }
    if (!row) {
      const t = settings.tracking;
      const plan = t.presenceChecks.enabled
        ? planPresenceChecks(
            a.startAt,
            a.endAt,
            t.presenceChecks.perShift,
            () => randomInt(1e9) / 1e9,
          ).filter((d) => d > clockIn)
        : [];
      const lostMs = t.trackingLostMinutes * 60_000;
      const next =
        clockOut || !t.enabled
          ? null
          : this.earliest([new Date(clockIn.getTime() + lostMs), plan[0]]);
      await tx.insert(sp).values({
        assignmentId: a.id,
        tenantId: a.tenantId,
        guardId: a.guardId,
        siteId: a.siteId,
        startAt: a.startAt,
        endAt: a.endAt,
        clockedInAt: clockIn,
        clockedOutAt: clockOut,
        graceMin: settings.shiftRules.leaveSiteGraceMinutes,
        lostMin: t.trackingLostMinutes,
        bufferM: settings.verification.boundaryBufferM,
        uploadS: t.uploadEverySeconds,
        presencePlan: plan,
        answerMin: t.presenceChecks.answerMinutes,
        nextCheckAt: next,
      });
      await this.watch(member, next);
      this.hub.emitDeltas(a.tenantId, [
        {
          guardId: a.guardId,
          assignmentId: a.id,
          siteId: a.siteId,
          clockedInAt: clockIn.toISOString(),
          clockedOutAt: clockOut?.toISOString() ?? null,
        },
      ]);
      return;
    }
    const sameIn = row.clockedInAt.getTime() === clockIn.getTime();
    const sameOut = (row.clockedOutAt?.getTime() ?? null) === (clockOut?.getTime() ?? null);
    if (sameIn && sameOut) return;
    const state = {
      zone: row.zone as ZoneState,
      outsideSince: row.outsideSince,
      lastPingAt: row.lastPingAt,
      tracking: row.tracking as TrackingState,
    };
    const next = clockOut
      ? null
      : this.earliest([
          nextPresenceCheck(state, {
            graceMs: row.graceMin * 60_000,
            lostMs: row.lostMin * 60_000,
            since: clockIn,
          }),
          row.presencePlan[0],
          row.presenceDueBy,
        ]);
    await tx
      .update(sp)
      .set({ clockedInAt: clockIn, clockedOutAt: clockOut, nextCheckAt: next })
      .where(eq(sp.assignmentId, a.id));
    if (clockOut) await this.forget(a, member);
    else await this.watch(member, next);
    this.hub.emitDeltas(a.tenantId, [
      {
        guardId: a.guardId,
        assignmentId: a.id,
        siteId: a.siteId,
        clockedInAt: clockIn.toISOString(),
        clockedOutAt: clockOut?.toISOString() ?? null,
      },
    ]);
  }

  private earliest(list: (Date | null | undefined)[]): Date | null {
    const ms = list.filter((d): d is Date => !!d).map((d) => d.getTime());
    return ms.length ? new Date(Math.min(...ms)) : null;
  }

  /** Brings the sweep's look forward (LT): the worker re-schedules after each look. */
  private async watch(member: string, at: Date | null): Promise<void> {
    if (!at) return;
    await this.redis
      .zadd(PRESENCE_DUE_KEY, "LT", at.getTime(), member)
      .catch((err: Error) =>
        this.logger.warn(
          { err: err.message },
          "presence index unavailable (rebuilt on worker start)",
        ),
      );
  }

  /** Shift over: off the map's live list and out of the sweep. */
  private async forget(a: ShiftForTracking, member: string): Promise<void> {
    await Promise.all([
      this.redis.zrem(PRESENCE_DUE_KEY, member),
      this.redis.eval(
        // Only remove the guard's entry if it is still this shift's (a second shift may have started).
        `local v = redis.call('HGET', KEYS[1], ARGV[1]) if v and string.find(v, ARGV[2], 1, true) then return redis.call('HDEL', KEYS[1], ARGV[1]) end return 0`,
        1,
        liveHashKey(a.tenantId),
        a.guardId,
        a.id,
      ),
    ]).catch((err: Error) => this.logger.warn({ err: err.message }, "live state cleanup failed"));
  }

  // ── presence checks ─────────────────────────────────────────────────────────────────────────────

  /**
   * The guard answered a check (a signed PRESENCE_CHECK event with a photo). Counts only for the check
   * that is open on this shift; a late answer (after it was marked missed) is kept as an event only.
   */
  async answerPresence(
    tx: Tx,
    a: { tenantId: string; assignmentId: string; guardId: string; siteId: string },
    answer: { checkId: string; eventId: string; at: Date; decision: string },
  ): Promise<"counted" | "not_open"> {
    const [row] = await tx
      .select()
      .from(sp)
      .where(eq(sp.assignmentId, a.assignmentId))
      .for("update");
    if (!row || row.presenceCheckId !== answer.checkId) return "not_open";
    await tx.insert(schema.presenceEvents).values({
      id: newId(),
      tenantId: a.tenantId,
      assignmentId: a.assignmentId,
      guardId: a.guardId,
      siteId: a.siteId,
      type: "PRESENCE_ANSWERED",
      at: answer.at,
      point: row.lastPoint,
      data: { checkId: answer.checkId, eventId: answer.eventId, decision: answer.decision },
    });
    const next = row.clockedOutAt
      ? null
      : this.earliest([
          nextPresenceCheck(
            {
              zone: row.zone as ZoneState,
              outsideSince: row.outsideSince,
              lastPingAt: row.lastPingAt,
              tracking: row.tracking as TrackingState,
            },
            {
              graceMs: row.graceMin * 60_000,
              lostMs: row.lostMin * 60_000,
              since: row.clockedInAt,
            },
          ),
          row.presencePlan[0],
        ]);
    await tx
      .update(sp)
      .set({
        presenceCheckId: null,
        presenceRequestedAt: null,
        presenceDueBy: null,
        presenceAnswered: sql`${sp.presenceAnswered} + 1`,
        nextCheckAt: next,
      })
      .where(eq(sp.assignmentId, a.assignmentId));
    return "counted";
  }

  // ── consent ─────────────────────────────────────────────────────────────────────────────────────

  /** The guard read the "location during shifts" screen and agreed (spec §16, versioned). */
  async consent(
    p: TenantPrincipal,
    version: number,
    ctx: RequestCtx,
  ): Promise<{ version: number }> {
    if (version !== TRACKING_CONSENT_VERSION)
      throw new AppProblem("VALIDATION_FAILED", "Please update the app");
    await this.tenantDb.run(p.tenantId, async (tx) => {
      await tx
        .update(schema.users)
        .set({ trackingConsentAt: new Date(), trackingConsentVersion: version })
        .where(eq(schema.users.id, p.userId));
      await this.audit.record(tx, {
        tenantId: p.tenantId,
        actor: { type: "user", id: p.userId },
        action: "staff.tracking_consent",
        targetType: "user",
        targetId: p.userId,
        data: { version },
        ctx,
      });
    });
    return { version };
  }

  /** The guard read the face-photo text again (v2: clients may see clock-in photos) and agreed. */
  async photoConsent(
    p: TenantPrincipal,
    version: number,
    ctx: RequestCtx,
  ): Promise<{ version: number }> {
    if (version !== PHOTO_CONSENT_VERSION)
      throw new AppProblem("VALIDATION_FAILED", "Please update the app");
    await this.tenantDb.run(p.tenantId, async (tx) => {
      await tx
        .update(schema.users)
        .set({ photoConsentAt: new Date(), photoConsentVersion: version })
        .where(eq(schema.users.id, p.userId));
      await this.audit.record(tx, {
        tenantId: p.tenantId,
        actor: { type: "user", id: p.userId },
        action: "staff.photo_consent",
        targetType: "user",
        targetId: p.userId,
        data: { version },
        ctx,
      });
    });
    return { version };
  }

  /** For the app's Today screen: has this guard agreed to the current consent text? */
  async consentVersion(tx: Tx, userId: string): Promise<number | null> {
    const [u] = await tx
      .select({ v: schema.users.trackingConsentVersion })
      .from(schema.users)
      .where(eq(schema.users.id, userId));
    return u?.v ?? null;
  }

  /** API-originated changes to the live map (clock-in/out, SOS) go out at once. */
  emit(tenantId: string, deltas: LiveDelta[]): void {
    this.hub.emitDeltas(tenantId, deltas);
  }
}
