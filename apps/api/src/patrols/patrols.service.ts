import { createHash } from "node:crypto";
import { Injectable, Logger } from "@nestjs/common";
import {
  currentTenantPlan,
  newId,
  patrolMediaKeys,
  raiseFakeGps,
  schema,
  selfieKeys,
  type Tx,
} from "@guardops/db";
import {
  bitsToSlots,
  CHECKPOINT_QR_PREFIX,
  countingRange,
  type EffectiveAttendance,
  type EventResult,
  type GuardEventPayload,
  type GuardPatrolInfo,
  HIGH_PRIORITY_ISSUES,
  issuesToMask,
  locationReasons,
  MAX_SELFIE_BYTES,
  PATROL_VOICE_MAX_BYTES,
  PatrolOverride,
  patrolVerdictFor,
  resolvePatrolSettings,
  type SlotConfig,
  slotAt,
  slotCount,
  slotsToBits,
  slotWindow,
  type TenantSettings,
  type VerificationReason,
} from "@guardops/shared";
import { and, asc, eq, gte, isNull, lte, sql } from "drizzle-orm";
import { siteOrHome } from "../notify/managers.js";
import { JobQueue } from "../queue/job-queue.js";
import { Storage } from "../storage/storage.js";

const ps = schema.patrolStatus;
const pl = schema.patrolLogs;
const asg = schema.shiftAssignments;

/** Assignment statuses meaning "the guard clocked in" (used to tell "patrols off" from "not on duty"). */
const ATTENDED = new Set(["on_duty", "completed"]);

export interface TickInput {
  body: GuardEventPayload;
  signed: { payload: string; signature: string };
  /** Reasons found by the shared checks (signature, phone, time, fake GPS). */
  reasons: Set<VerificationReason>;
  trusted: { time: Date; source: string };
  now: Date;
  deviceId: string;
  company: { settings: TenantSettings };
}

type StatusRow = typeof ps.$inferSelect;

const slotConfig = (r: {
  startAt: Date;
  endAt: Date;
  intervalMin: number;
  earlyMin: number;
  graceMin: number;
}): SlotConfig => ({
  startAt: r.startAt,
  endAt: r.endAt,
  intervalMinutes: r.intervalMin,
  earlyWindowMinutes: r.earlyMin,
  graceMinutes: r.graceMin,
});

/** When the shift's next counted, unticked slot becomes missed (the worker's next look). */
function nextDue(
  cfg: SlotConfig,
  s: { first: number; last: number; completed: string; missed: string },
): Date | null {
  const done = new Set([...bitsToSlots(s.completed), ...bitsToSlots(s.missed)]);
  for (let k = s.first; k <= s.last; k++) if (!done.has(k)) return slotWindow(cfg, k).closesAt;
  return null;
}

/**
 * Patrols (spec §10): the single `patrol_status` row per shift, ticks (signed PATROL events from the
 * phone's offline queue) and the reports a guard sends with them.
 */
@Injectable()
export class PatrolsService {
  private readonly logger = new Logger("Patrols");

  constructor(
    private readonly storage: Storage,
    private readonly queue: JobQueue,
  ) {}

  /** Company → site → post settings in force for a shift (invalid combinations fall back to company). */
  async settingsFor(
    tx: Tx,
    company: TenantSettings,
    siteId: string,
    postId: string | null,
  ): Promise<TenantSettings["patrols"]> {
    const [site] = await tx
      .select({ o: schema.sites.patrolOverrides })
      .from(schema.sites)
      .where(eq(schema.sites.id, siteId));
    const [post] = postId
      ? await tx
          .select({ o: schema.posts.patrolOverrides })
          .from(schema.posts)
          .where(eq(schema.posts.id, postId))
      : [];
    const r = resolvePatrolSettings(
      company.patrols,
      PatrolOverride.safeParse(site?.o ?? {}).data ?? {},
      PatrolOverride.safeParse(post?.o ?? {}).data ?? {},
    );
    const s = r.ok ? r.value.settings : company.patrols;
    // Plan switches (D-105): photo / voice notes only when the plan includes them.
    const plan = await currentTenantPlan(tx);
    if (!plan) return s;
    return {
      ...s,
      photoNotes: s.photoNotes && plan.features.patrolPhotoNotes,
      voiceNotes: s.voiceNotes && plan.features.patrolVoiceNotes,
    };
  }

  /** The shift's post, or the site's first post when the shift names none (every site has one). */
  async postFor(tx: Tx, siteId: string, postId: string | null): Promise<string | null> {
    if (postId) return postId;
    const [p] = await tx
      .select({ id: schema.posts.id })
      .from(schema.posts)
      .where(and(eq(schema.posts.siteId, siteId), isNull(schema.posts.deletedAt)))
      .orderBy(asc(schema.posts.sortOrder), asc(schema.posts.createdAt))
      .limit(1);
    return p?.id ?? null;
  }

  /** The post's checkpoint route, in order. */
  async route(tx: Tx, postId: string | null) {
    if (!postId) return [];
    return tx
      .select({
        id: schema.checkpoints.id,
        label: schema.checkpoints.label,
        order: schema.checkpoints.routeOrder,
        tagUid: schema.checkpoints.tagUid,
      })
      .from(schema.checkpoints)
      .where(and(eq(schema.checkpoints.postId, postId), isNull(schema.checkpoints.deletedAt)))
      .orderBy(asc(schema.checkpoints.routeOrder), asc(schema.checkpoints.createdAt));
  }

  /**
   * Keeps `patrol_status` in step with the final clock times (called by CorrectionsService.recompute
   * after every clock event, review and correction). Creates the row at the first clock-in, copying
   * the settings in force (spec §10.1); later clock-time changes only move the counted range.
   */
  async sync(
    tx: Tx,
    a: {
      id: string;
      tenantId: string;
      guardId: string;
      siteId: string;
      postId: string | null;
      startAt: Date;
      endAt: Date;
    },
    effective: EffectiveAttendance | null,
    company: TenantSettings,
  ): Promise<void> {
    const clockIn = effective?.clockIn?.time ?? null;
    const clockOut = effective?.clockOut?.time ?? null;
    const [row] = await tx.select().from(ps).where(eq(ps.assignmentId, a.id)).for("update");
    if (!row) {
      if (!clockIn) return;
      const postId = await this.postFor(tx, a.siteId, a.postId);
      const p = await this.settingsFor(tx, company, a.siteId, postId);
      if (!p.enabled) return;
      const cfg: SlotConfig = {
        startAt: a.startAt,
        endAt: a.endAt,
        intervalMinutes: p.intervalMinutes,
        earlyWindowMinutes: p.earlyWindowMinutes,
        graceMinutes: p.graceMinutes,
      };
      const range = countingRange(cfg, clockIn, clockOut);
      const zero = slotsToBits([]);
      const due = nextDue(cfg, { ...range, completed: zero, missed: zero });
      await tx.insert(ps).values({
        assignmentId: a.id,
        tenantId: a.tenantId,
        guardId: a.guardId,
        siteId: a.siteId,
        postId,
        startAt: a.startAt,
        endAt: a.endAt,
        intervalMin: p.intervalMinutes,
        earlyMin: p.earlyWindowMinutes,
        graceMin: p.graceMinutes,
        mode: p.mode,
        noteRule: p.note,
        alertAfter: p.alertAfterMissed,
        lowMovementM: p.lowMovementCheck ? p.lowMovementMeters : null,
        photoNotes: p.photoNotes,
        voiceNotes: p.voiceNotes,
        slotCount: slotCount(cfg),
        firstSlot: range.first,
        lastSlot: range.last,
        expectedCount: Math.max(0, range.last - range.first + 1),
        completedSlots: zero,
        lateSlots: zero,
        missedSlots: zero,
        nextDueAt: due,
      });
      if (due) await this.watch(a.tenantId, a.id, due);
      return;
    }
    const cfg = slotConfig(row);
    const range = countingRange(cfg, clockIn, clockOut);
    if (range.first === row.firstSlot && range.last === row.lastSlot) return;
    // Missed marks outside the new range no longer count; ticks that happened stay.
    const missed = bitsToSlots(row.missedSlots).filter((k) => k >= range.first && k <= range.last);
    const missedBits = slotsToBits(missed);
    // Counts follow the range too (D-052): a tick in a slot that no longer counts stays in the
    // history (the timeline shows it greyed) but not in the figures.
    const inRange = (k: number) => k >= range.first && k <= range.last;
    const done = bitsToSlots(row.completedSlots).filter(inRange);
    const late = new Set(bitsToSlots(row.lateSlots));
    const lateCount = done.filter((k) => late.has(k)).length;
    const due = nextDue(cfg, { ...range, completed: row.completedSlots, missed: missedBits });
    await tx
      .update(ps)
      .set({
        firstSlot: range.first,
        lastSlot: range.last,
        expectedCount: Math.max(0, range.last - range.first + 1),
        missedSlots: missedBits,
        missedCount: missed.length,
        completedCount: done.length,
        onTimeCount: done.length - lateCount,
        lateCount,
        nextDueAt: due,
      })
      .where(eq(ps.assignmentId, a.id));
    if (due && due.getTime() !== row.nextDueAt?.getTime()) await this.watch(a.tenantId, a.id, due);
  }

  private watch(tenantId: string, assignmentId: string, at: Date) {
    return this.queue.enqueuePatrolWatch({ tenantId, assignmentId, at: at.toISOString() });
  }

  /** For the guard app's Home card (GET /v1/me/today). Before clock-in: a preview from the plan. */
  async guardInfo(
    tx: Tx,
    company: TenantSettings,
    a: {
      assignmentId: string;
      siteId: string;
      postId: string | null;
      startAt: Date;
      endAt: Date;
      clockedInAt: Date | null;
    },
  ): Promise<GuardPatrolInfo | null> {
    const [row] = await tx.select().from(ps).where(eq(ps.assignmentId, a.assignmentId));
    const postId = row?.postId ?? (await this.postFor(tx, a.siteId, a.postId));
    if (row) {
      const route = row.mode === "checkpoints" ? await this.route(tx, postId) : [];
      return {
        intervalMinutes: row.intervalMin,
        earlyWindowMinutes: row.earlyMin,
        graceMinutes: row.graceMin,
        mode: row.mode === "checkpoints" && route.length ? "checkpoints" : "tick",
        note: row.noteRule,
        photoNotes: row.photoNotes,
        voiceNotes: row.voiceNotes,
        first: row.firstSlot,
        last: row.lastSlot,
        completed: bitsToSlots(row.completedSlots),
        late: bitsToSlots(row.lateSlots),
        missed: bitsToSlots(row.missedSlots),
        checkpoints: route.map(({ id, label, order }) => ({ id, label, order })),
      };
    }
    const p = await this.settingsFor(tx, company, a.siteId, postId);
    if (!p.enabled) return null;
    const cfg: SlotConfig = {
      startAt: a.startAt,
      endAt: a.endAt,
      intervalMinutes: p.intervalMinutes,
      earlyWindowMinutes: p.earlyWindowMinutes,
      graceMinutes: p.graceMinutes,
    };
    const range = countingRange(cfg, a.clockedInAt ?? a.startAt, null);
    const route = p.mode === "checkpoints" ? await this.route(tx, postId) : [];
    return {
      intervalMinutes: p.intervalMinutes,
      earlyWindowMinutes: p.earlyWindowMinutes,
      graceMinutes: p.graceMinutes,
      mode: p.mode === "checkpoints" && route.length ? "checkpoints" : "tick",
      note: p.note,
      photoNotes: p.photoNotes,
      voiceNotes: p.voiceNotes,
      first: range.first,
      last: range.last,
      completed: [],
      late: [],
      missed: [],
      checkpoints: route.map(({ id, label, order }) => ({ id, label, order })),
    };
  }

  /**
   * One patrol tick (spec §10.4): same zero-trust checks as a clock-in, then the slot comes from the
   * trusted time and one atomic UPDATE sets its bit — so double taps and offline replays can never
   * count twice. Refused ticks are stored too (evidence), but set no bit.
   */
  async ingestTick(tx: Tx, tenantId: string, guardId: string, x: TickInput): Promise<EventResult> {
    const { body, reasons, trusted, now } = x;
    const patrol = body.patrol!;
    const t = trusted.time;

    // Already stored? (look only near the event time, so the hypertable checks few chunks)
    const [seen] = await tx
      .select({ decision: pl.decision, reasons: pl.reasons, time: pl.time })
      .from(pl)
      .where(
        and(
          eq(pl.id, body.id),
          gte(pl.time, new Date(t.getTime() - 3 * 86_400_000)),
          lte(pl.time, new Date(t.getTime() + 3 * 86_400_000)),
        ),
      );
    if (seen)
      return {
        id: body.id,
        status: "duplicate",
        reasons: seen.reasons as VerificationReason[],
        trustedTime: seen.time.toISOString(),
      };

    // ── the shift's patrol row ──
    let row: StatusRow | null = null;
    let siteId: string | null = null;
    if (body.assignmentId) {
      const [r] = await tx
        .select()
        .from(ps)
        .where(and(eq(ps.assignmentId, body.assignmentId), eq(ps.guardId, guardId)));
      row = r ?? null;
      if (!row) {
        const [a] = await tx
          .select({ status: asg.status, siteId: schema.shifts.siteId })
          .from(asg)
          .innerJoin(schema.shifts, eq(schema.shifts.id, asg.shiftId))
          .where(and(eq(asg.id, body.assignmentId), eq(asg.guardId, guardId)));
        siteId = a?.siteId ?? null;
        reasons.add(a && ATTENDED.has(a.status) ? "PATROLS_OFF" : "NOT_ON_DUTY");
      } else siteId = row.siteId;
    } else reasons.add("NOT_ON_DUTY");

    // ── slot (from the trusted time; the phone's slot is only a hint) ──
    let slot: { slot: number; status: "ON_TIME" | "LATE" } | null = null;
    if (row) {
      const cfg = slotConfig(row);
      slot = slotAt(cfg, t);
      if (!slot || slot.slot < row.firstSlot || slot.slot > row.lastSlot) {
        reasons.add("OUTSIDE_SLOT");
        slot = slot && slot.slot >= row.firstSlot && slot.slot <= row.lastSlot ? slot : null;
      }
    }

    // ── place ──
    const loc = body.location;
    let distanceM: number | null = null;
    let accuracyThresholdM = x.company.settings.verification.accuracyThresholdM;
    if (siteId) {
      const [d] = await tx
        .select({
          threshold: schema.sites.accuracyThresholdM,
          d: loc
            ? sql<number>`ST_Distance(${schema.sites.geofence}::geography,
                 ST_SetSRID(ST_MakePoint(${loc.lon}, ${loc.lat}), 4326)::geography)`
            : sql<null>`NULL`,
        })
        .from(schema.sites)
        .where(eq(schema.sites.id, siteId));
      if (d?.threshold) accuracyThresholdM = d.threshold;
      distanceM = d?.d != null ? Number(d.d) : null;
    }
    const route = row?.mode === "checkpoints" ? await this.route(tx, row.postId) : [];
    const checkpointMode = route.length > 0;
    const placeReasons = locationReasons({
      location: loc,
      distanceM,
      accuracyThresholdM,
      boundaryBufferM: x.company.settings.verification.boundaryBufferM,
      qr: null,
      qrRequired: false,
    });
    for (const r of placeReasons) {
      // Checkpoint mode: the scanned tags prove the place, so weak/no GPS is fine — but a phone that
      // reports being outside the site is still refused.
      if (checkpointMode && r !== "OUTSIDE_BOUNDARY") continue;
      reasons.add(r);
    }

    // ── checkpoints (all of the post's route, each scanned inside this slot's window) ──
    let checkpointIds: string[] | null = null;
    if (checkpointMode && row) {
      const byTag = new Map(route.map((c) => [c.tagUid, c.id]));
      const window = slot ? slotWindow(slotConfig(row), slot.slot) : null;
      const scanned = new Set<string>();
      for (const s of patrol.checkpoints) {
        if (!s.code.startsWith(CHECKPOINT_QR_PREFIX)) continue;
        const id = byTag.get(s.code.slice(CHECKPOINT_QR_PREFIX.length));
        // The scan's time, from the same boot clock as the event itself.
        const at = new Date(t.getTime() - (body.clock.elapsedMs - s.elapsedMs));
        if (id && window && at >= window.opensAt && at < window.closesAt) scanned.add(id);
      }
      checkpointIds = [...scanned];
      if (route.some((c) => !scanned.has(c.id))) reasons.add("CHECKPOINTS_INCOMPLETE");
    }

    // ── low movement (optional): hardly moved since the last tick ──
    if (row?.lowMovementM && loc && row.lastPoint) {
      const [m] = await tx
        .select({
          d: sql<number>`ST_Distance(${ps.lastPoint}::geography,
               ST_SetSRID(ST_MakePoint(${loc.lon}, ${loc.lat}), 4326)::geography)`,
        })
        .from(ps)
        .where(eq(ps.assignmentId, row.assignmentId));
      if (m && Number(m.d) < row.lowMovementM) reasons.add("LOW_MOVEMENT");
    }

    const verdict = patrolVerdictFor(reasons);
    const counted = verdict.decision !== "rejected" && !!row && !!slot;

    // ── photo / voice (only kept when they arrived intact; a bad file never refuses the tick) ──
    let photoKey: string | null = null;
    let voiceKey: string | null = null;
    if (counted && patrol.photo && row?.photoNotes) {
      const raw = selfieKeys(tenantId, guardId, patrol.photo.photoId).raw;
      const bytes = await this.storage.get(raw);
      if (
        bytes &&
        bytes.byteLength <= MAX_SELFIE_BYTES &&
        createHash("sha256").update(bytes).digest("hex") === patrol.photo.sha256
      ) {
        photoKey = patrolMediaKeys(tenantId, guardId, patrol.photo.photoId).photo;
      }
    }
    if (counted && patrol.voice && row?.voiceNotes) {
      const key = patrolMediaKeys(tenantId, guardId, patrol.voice.voiceId).voice;
      const bytes = await this.storage.get(key);
      if (
        bytes &&
        bytes.byteLength <= PATROL_VOICE_MAX_BYTES &&
        createHash("sha256").update(bytes).digest("hex") === patrol.voice.sha256
      ) {
        voiceKey = key;
      }
    }

    // ── the atomic slot update ──
    let status: "ON_TIME" | "LATE" | "REFUSED" = "REFUSED";
    if (counted && row && slot) {
      const k0 = slot.slot - 1;
      const late = slot.status === "LATE";
      const point = loc ? sql`ST_SetSRID(ST_MakePoint(${loc.lon}, ${loc.lat}), 4326)` : null;
      const done = await tx
        .update(ps)
        .set({
          completedSlots: sql`set_bit(${ps.completedSlots}, ${k0}, 1)`,
          lateSlots: late ? sql`set_bit(${ps.lateSlots}, ${k0}, 1)` : sql`${ps.lateSlots}`,
          // An offline tick may arrive after the worker marked the slot missed: undo that.
          missedCount: sql`${ps.missedCount} - get_bit(${ps.missedSlots}, ${k0})`,
          missedSlots: sql`set_bit(${ps.missedSlots}, ${k0}, 0)`,
          completedCount: sql`${ps.completedCount} + 1`,
          onTimeCount: sql`${ps.onTimeCount} + ${late ? 0 : 1}`,
          lateCount: sql`${ps.lateCount} + ${late ? 1 : 0}`,
          lastPatrolAt: sql`GREATEST(${ps.lastPatrolAt}, ${t.toISOString()}::timestamptz)`,
          ...(point ? { lastPoint: point } : {}),
          // A new tick ends the missed streak, so the next streak alerts again. An old offline tick
          // (for a slot before the latest missed one) doesn't: the guard still hasn't patrolled since.
          ...(slot.slot >= Math.max(0, ...bitsToSlots(row.missedSlots))
            ? { alertedStreak: 0 }
            : {}),
        })
        .where(
          and(eq(ps.assignmentId, row.assignmentId), sql`get_bit(${ps.completedSlots}, ${k0}) = 0`),
        )
        .returning({ id: ps.assignmentId });
      if (!done.length) {
        // This slot was already ticked (a double tap or a second phone event): harmless.
        return { id: body.id, status: "duplicate", reasons: [], trustedTime: t.toISOString() };
      }
      status = slot.status;
    }

    await tx.insert(pl).values({
      time: t,
      id: body.id,
      tenantId,
      assignmentId: row?.assignmentId ?? body.assignmentId ?? null,
      guardId,
      siteId,
      deviceId: x.deviceId,
      slot: slot?.slot ?? null,
      status,
      decision: verdict.decision,
      point: loc ? sql`ST_SetSRID(ST_MakePoint(${loc.lon}, ${loc.lat}), 4326)` : null,
      accuracyM: loc?.accuracyM ?? null,
      distanceM,
      timeSource: trusted.source,
      receivedAt: now,
      verificationScore: verdict.score,
      reasons: verdict.reasons,
      issueCodes: counted ? issuesToMask(patrol.issues) : 0,
      comment: counted ? patrol.note || null : null,
      photoKey,
      voiceKey,
      voiceSeconds: voiceKey ? (patrol.voice?.seconds ?? null) : null,
      checkpointIds,
      payload: x.signed.payload,
      signature: x.signed.signature,
    });

    if (photoKey && patrol.photo)
      await this.queue.enqueuePatrolPhoto({
        tenantId,
        guardId,
        photoId: patrol.photo.photoId,
        sha256: patrol.photo.sha256,
      });

    // ── a reported problem alerts the supervisors (spec §10.4): the alert row starts the company's
    // "patrol issue" ladder (high priority at once; low priority only if the company asked for it) ──
    if (counted && patrol.issues.length && row) {
      const high = patrol.issues.some((i) => HIGH_PRIORITY_ISSUES.has(i));
      await tx.insert(schema.alerts).values({
        id: newId(),
        tenantId,
        kind: "patrol_issue",
        priority: high ? "high" : "low",
        siteId: row.siteId,
        guardId,
        assignmentId: row.assignmentId,
        data: { issues: patrol.issues, note: patrol.note ?? null, eventId: body.id },
      });
    }
    if (reasons.has("MOCK_LOCATION")) {
      this.logger.warn({ tenantId, guardId, siteId }, "fake GPS detected on a patrol tick");
      await raiseFakeGps(
        tx,
        tenantId,
        {
          guardId,
          siteId: await siteOrHome(tx, guardId, siteId),
          assignmentId: row?.assignmentId ?? null,
          source: "patrol",
        },
        x.now,
      );
    }

    return {
      id: body.id,
      status: verdict.decision,
      reasons: verdict.reasons,
      trustedTime: t.toISOString(),
    };
  }
}
