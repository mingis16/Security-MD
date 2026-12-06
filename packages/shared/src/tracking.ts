/**
 * Live tracking during shifts (spec §9.7, §12.1, §15; Phase 6). Shared by the guard app (what it records
 * and when it warns the guard), the API (what it accepts), the worker ("left site", "tracking lost")
 * and the admin map (pin colours), so all four always agree.
 *
 * Privacy (spec §16): points are only recorded between clock-in and clock-out. The app never starts
 * tracking outside a shift and the server refuses points that don't belong to an open shift.
 */
import { z } from "zod";
import { DeviceClock, SignedEvent, type TimeAnchor } from "./attendance";
import type { UiStatus } from "./enums";
import { distanceM, Lat, Lon, type Position } from "./sites";

// ── what the phone sends ────────────────────────────────────────────────────────────────────────────

export const MAX_PINGS_PER_BATCH = 100;
export const MAX_PING_PAYLOAD_BYTES = 16_384;
/** Points older than this are refused (a phone that was off for days sends nothing useful). */
export const MAX_PING_AGE_MS = 3 * 86_400_000;

/** One location fix. Time is the monotonic clock (time since switch-on), never the phone's clock. */
export const PingPoint = z.object({
  elapsedMs: z.number().int().min(0),
  lat: Lat,
  lon: Lon,
  accuracyM: z.number().min(0).max(100_000),
  /** Metres per second, when the phone knows it. */
  speed: z.number().min(0).max(200).nullable(),
  battery: z.number().int().min(0).max(100).nullable(),
  mocked: z.boolean(),
});
export type PingPoint = z.infer<typeof PingPoint>;

/**
 * The signed body of one batch (signed like guard events: the exact UTF-8 bytes of the JSON string).
 * All points of a batch come from one switch-on (`bootId`); `clock` is the monotonic clock when the
 * batch was signed, so the server can date every point.
 */
export const PingBatchPayload = z.object({
  v: z.literal(1),
  /** UUID made on the phone; the idempotency key (sending a batch twice stores it once). */
  id: z.uuid(),
  deviceId: z.uuid(),
  assignmentId: z.uuid(),
  bootId: z.string().min(1).max(64),
  clock: DeviceClock,
  points: z.array(PingPoint).min(1).max(MAX_PINGS_PER_BATCH),
  appVersion: z.string().max(40),
});
export type PingBatchPayload = z.infer<typeof PingBatchPayload>;

export const PingBatchRequest = z.object({
  payload: z.string().min(2).max(MAX_PING_PAYLOAD_BYTES),
  signature: SignedEvent.shape.signature,
});
export type PingBatchRequest = z.infer<typeof PingBatchRequest>;

export interface PingBatchResponse {
  /** stopped = no open shift (clocked out, shift over, tracking off): the app stops tracking. */
  status: "accepted" | "duplicate" | "stopped";
  /** Points kept (points that can't be dated, or fall outside the shift, are dropped). */
  accepted: number;
  serverTime: string;
  uploadEverySeconds: number;
  /** A random presence check waiting for the guard (spec §9.7), if any. */
  presenceCheck: { id: string; dueBy: string } | null;
}

/**
 * The server's time for a point. Same switch-on as the batch's clock ⇒ counted back from "now"; an
 * earlier switch-on ⇒ from that boot's saved anchor; otherwise it can't be dated (null).
 */
export function pingTime(args: {
  now: Date;
  clock: DeviceClock;
  bootId: string;
  elapsedMs: number;
  anchor: TimeAnchor | null;
}): Date | null {
  const { now, clock, bootId, elapsedMs, anchor } = args;
  let t: number;
  if (bootId === clock.bootId) {
    if (elapsedMs > clock.elapsedMs + 5_000) return null;
    t = now.getTime() - (clock.elapsedMs - elapsedMs);
  } else if (anchor && anchor.bootId === bootId) {
    t = anchor.serverTime.getTime() + (elapsedMs - anchor.elapsedMs);
  } else return null;
  if (t > now.getTime() + 5_000 || t < now.getTime() - MAX_PING_AGE_MS) return null;
  return new Date(Math.min(t, now.getTime()));
}

// ── what the phone keeps ────────────────────────────────────────────────────────────────────────────

/**
 * Adaptive recording on the phone (spec §12.1: ~30 s moving, ~2–3 min still): fixes come every 30 s
 * and a fix is kept when the guard moved, or as a heartbeat when standing still (DECISIONS D-062).
 */
export const TRACK_SAMPLE_MS = 30_000;
export const TRACK_HEARTBEAT_MS = 150_000;
export const TRACK_MIN_MOVE_M = 15;

export function keepPoint(
  prev: { lat: number; lon: number; elapsedMs: number } | null,
  p: { lat: number; lon: number; elapsedMs: number; accuracyM: number },
): boolean {
  if (!prev) return true;
  if (p.elapsedMs - prev.elapsedMs >= TRACK_HEARTBEAT_MS) return true;
  const moved = distanceM([prev.lon, prev.lat], [p.lon, p.lat]);
  // Movement smaller than the GPS error is just noise.
  return moved >= Math.max(TRACK_MIN_MOVE_M, p.accuracyM);
}

// ── on site / left site / tracking lost (spec §9.7) ─────────────────────────────────────────────────

export const ZONE_STATES = ["unknown", "inside", "outside", "left"] as const;
/** unknown: no usable point yet · outside: out, still in the grace time · left: out past the grace. */
export type ZoneState = (typeof ZONE_STATES)[number];
export const TRACKING_STATES = ["ok", "lost"] as const;
export type TrackingState = (typeof TRACKING_STATES)[number];

/** Fixes worse than this never decide inside / outside. */
export const ZONE_MAX_ACCURACY_M = 150;

/**
 * Inside when within the site boundary + buffer; outside only when *certainly* outside (even the edge
 * of the GPS error circle is beyond the buffer); anything else decides nothing. An honest guard with a
 * weak fix is never called "left site".
 */
export function classifyPoint(
  distanceToSiteM: number,
  accuracyM: number,
  bufferM: number,
): "inside" | "outside" | "unsure" {
  if (accuracyM > ZONE_MAX_ACCURACY_M) return "unsure";
  if (distanceToSiteM <= bufferM) return "inside";
  if (distanceToSiteM - accuracyM > bufferM) return "outside";
  return "unsure";
}

export interface PresenceState {
  zone: ZoneState;
  /** First certainly-outside point of the current trip out. */
  outsideSince: Date | null;
  lastPingAt: Date | null;
  tracking: TrackingState;
}

export const PRESENCE_EVENT_TYPES = [
  "ZONE_EXIT",
  "ZONE_RETURN",
  "TRACKING_LOST",
  "TRACKING_RESUMED",
] as const;
export type PresenceEventType = (typeof PRESENCE_EVENT_TYPES)[number];
export interface PresenceEvent {
  type: PresenceEventType;
  /** When it happened: the exit = when the guard went out; lost = last point + the allowed silence. */
  at: Date;
}

export const initialPresence = (): PresenceState => ({
  zone: "unknown",
  outsideSince: null,
  lastPingAt: null,
  tracking: "ok",
});

/**
 * Feeds new points (any order) into the state. Points not newer than the last one seen are stored but
 * decide nothing (a late offline batch never rewinds the live picture).
 */
export function applyPoints(
  prev: PresenceState,
  points: readonly { at: Date; cls: "inside" | "outside" | "unsure" }[],
  opts: { graceMs: number },
): { state: PresenceState; events: PresenceEvent[] } {
  const s: PresenceState = { ...prev };
  const events: PresenceEvent[] = [];
  const sorted = [...points].sort((a, b) => a.at.getTime() - b.at.getTime());
  for (const p of sorted) {
    if (s.lastPingAt && p.at.getTime() <= s.lastPingAt.getTime()) continue;
    if (s.tracking === "lost") {
      events.push({ type: "TRACKING_RESUMED", at: p.at });
      s.tracking = "ok";
    }
    s.lastPingAt = p.at;
    if (p.cls === "inside") {
      if (s.zone === "left") events.push({ type: "ZONE_RETURN", at: p.at });
      s.zone = "inside";
      s.outsideSince = null;
    } else if (p.cls === "outside") {
      if (s.zone === "inside" || s.zone === "unknown") {
        s.zone = "outside";
        s.outsideSince = p.at;
      }
      if (s.zone === "outside" && p.at.getTime() - s.outsideSince!.getTime() >= opts.graceMs) {
        s.zone = "left";
        events.push({ type: "ZONE_EXIT", at: s.outsideSince! });
      }
    }
  }
  return { state: s, events };
}

/**
 * Time passing with no new points (the worker's sweep): the grace runs out ⇒ left site; silence for
 * too long ⇒ tracking lost. `since` = clock-in (the silence counts from there before the first point).
 */
export function applyClock(
  prev: PresenceState,
  now: Date,
  opts: { graceMs: number; lostMs: number; since: Date },
): { state: PresenceState; events: PresenceEvent[] } {
  const s: PresenceState = { ...prev };
  const events: PresenceEvent[] = [];
  if (s.zone === "outside" && s.outsideSince) {
    if (now.getTime() - s.outsideSince.getTime() >= opts.graceMs) {
      s.zone = "left";
      events.push({ type: "ZONE_EXIT", at: s.outsideSince });
    }
  }
  const ref = (s.lastPingAt ?? opts.since).getTime();
  if (s.tracking === "ok" && now.getTime() - ref >= opts.lostMs) {
    s.tracking = "lost";
    events.push({ type: "TRACKING_LOST", at: new Date(ref + opts.lostMs) });
  }
  return { state: s, events };
}

/** When the sweep must look at this shift next (null = nothing can happen without new points). */
export function nextPresenceCheck(
  s: PresenceState,
  opts: { graceMs: number; lostMs: number; since: Date },
): Date | null {
  const at: number[] = [];
  if (s.zone === "outside" && s.outsideSince) at.push(s.outsideSince.getTime() + opts.graceMs);
  if (s.tracking === "ok") at.push((s.lastPingAt ?? opts.since).getTime() + opts.lostMs);
  return at.length ? new Date(Math.min(...at)) : null;
}

// ── random presence checks (spec §9.7, optional) ───────────────────────────────────────────────────

/** No check in the first / last half hour of a shift (arriving, handing over). */
export const PRESENCE_EDGE_MS = 30 * 60_000;

/**
 * Picks `count` check times: the usable part of the shift is cut into equal parts and one random moment
 * is chosen in each, so checks are spread out but can't be predicted. `random` returns [0, 1).
 */
export function planPresenceChecks(
  startAt: Date,
  endAt: Date,
  count: number,
  random: () => number,
): Date[] {
  const from = startAt.getTime() + PRESENCE_EDGE_MS;
  const to = endAt.getTime() - PRESENCE_EDGE_MS;
  if (count < 1 || to <= from) return [];
  const part = (to - from) / count;
  return Array.from(
    { length: count },
    (_, i) => new Date(Math.floor(from + part * i + random() * part)),
  );
}

/**
 * The guard has `answerMinutes` from the moment the phone hears about the check. The phone hears at its
 * next upload, so the server waits one upload interval more, plus a minute for a slow network.
 */
export function presenceDueBy(
  requestedAt: Date,
  uploadEverySeconds: number,
  answerMinutes: number,
): Date {
  return new Date(
    requestedAt.getTime() + uploadEverySeconds * 1000 + answerMinutes * 60_000 + 60_000,
  );
}

// ── map pins (spec §12.2) ───────────────────────────────────────────────────────────────────────────

export const PIN_REASONS = [
  "sos",
  "left_site",
  "late",
  "tracking_lost",
  "outside",
  "low_accuracy",
  "starting",
  "on_site",
  "off_duty",
] as const;
export type PinReason = (typeof PIN_REASONS)[number];

/** An SOS keeps the pin red this long (until Phase 7 adds "acknowledged"). */
export const SOS_PIN_MS = 60 * 60_000;
/** Not clocked in this long after the start ⇒ red (spec §12.2: "10+ min late"). */
export const LATE_RED_MS = 10 * 60_000;
/** Amber from this long before the start until clock-in ("approaching start"). */
export const STARTING_MS = 30 * 60_000;

export interface PinInput {
  now: Date;
  startAt: Date;
  endAt: Date;
  clockedInAt: Date | null;
  clockedOutAt: Date | null;
  zone: ZoneState | null;
  tracking: TrackingState | null;
  accuracyM: number | null;
  accuracyThresholdM: number;
  sosAt: Date | null;
}

/**
 * Pin colour + the plain reason. Green: on site · amber: approaching start, weak GPS, tracking lost,
 * just outside · red: left site, 10+ min late, SOS · grey: off duty. Red beats amber beats green.
 */
export function livePin(i: PinInput): { status: UiStatus; reason: PinReason } {
  const now = i.now.getTime();
  if (i.sosAt && now - i.sosAt.getTime() < SOS_PIN_MS) return { status: "danger", reason: "sos" };
  const onDuty = !!i.clockedInAt && !i.clockedOutAt;
  if (onDuty) {
    if (i.zone === "left") return { status: "danger", reason: "left_site" };
    if (i.tracking === "lost") return { status: "warn", reason: "tracking_lost" };
    if (i.zone === "outside") return { status: "warn", reason: "outside" };
    if (i.accuracyM !== null && i.accuracyM > i.accuracyThresholdM)
      return { status: "warn", reason: "low_accuracy" };
    return { status: "ok", reason: "on_site" };
  }
  if (!i.clockedInAt && now < i.endAt.getTime()) {
    const start = i.startAt.getTime();
    if (now - start >= LATE_RED_MS) return { status: "danger", reason: "late" };
    if (now >= start - STARTING_MS) return { status: "warn", reason: "starting" };
  }
  return { status: "idle", reason: "off_duty" };
}

// ── what the admin app gets ─────────────────────────────────────────────────────────────────────────

export interface LivePosition {
  lat: number;
  lon: number;
  accuracyM: number;
  at: string;
  battery: number | null;
  speed: number | null;
}

/** One guard on the map / Today list (first load). The browser works out the pin with `livePin`. */
export interface LiveGuard {
  guardId: string;
  guardName: string;
  assignmentId: string;
  siteId: string;
  siteName: string;
  clientId: string | null;
  startAt: string;
  endAt: string;
  clockedInAt: string | null;
  clockedOutAt: string | null;
  position: LivePosition | null;
  zone: ZoneState | null;
  tracking: TrackingState | null;
  sosAt: string | null;
  accuracyThresholdM: number;
}

export interface LiveSite {
  id: string;
  name: string;
  clientId: string | null;
  center: Position;
}

export interface LiveSnapshot {
  serverTime: string;
  guards: LiveGuard[];
  sites: LiveSite[];
}

/**
 * A change pushed over the WebSocket (spec §15: at most one per guard per 5 s). Only what changed is
 * sent; `acceptedAt` is when the API took the batch in (used to measure the < 5 s target).
 */
export interface LiveDelta {
  guardId: string;
  assignmentId: string;
  siteId: string;
  position?: LivePosition;
  zone?: ZoneState;
  tracking?: TrackingState;
  clockedInAt?: string | null;
  clockedOutAt?: string | null;
  sosAt?: string | null;
  acceptedAt?: string;
}

export const LIVE_EVENTS = {
  guards: "live:guards",
  alert: "live:alert",
  /** Phase 7: alerts were raised, escalated, acknowledged or resolved — refresh the list and badge. */
  alerts: "live:alerts",
} as const;

/** Pushed on `live:alerts` (to the company room, and to each site's room for its own alerts). */
export interface LiveAlertsChanged {
  alertIds: string[];
  /** Something urgent (SOS, missed wellness check): the admin plays a sound. */
  emergency: boolean;
  at: string;
}

/** Pushed on `live:alert`: a tracking alert was raised, or closed on its own (guard came back). */
export interface LiveAlertEvent {
  alertId: string;
  kind: "left_site" | "tracking_lost" | "presence_missed";
  priority: "high" | "low";
  siteId: string;
  guardId: string;
  assignmentId: string;
  at: string;
  resolved: boolean;
}
/** Server-side throttle per guard (spec §15). */
export const LIVE_THROTTLE_MS = 5_000;

/** Route of one shift for the map (downsampled on the server). */
export interface LiveRoute {
  assignmentId: string;
  points: { lat: number; lon: number; at: string; accuracyM: number }[];
  events: { type: string; at: string }[];
}

/** Numbers for the admin Home and the Live page header. */
export interface LiveSummary {
  serverTime: string;
  onDuty: number;
  late: number;
  /** Phase 7: marked absent today (no clock-in by the absent time). */
  absent: number;
  leftSite: number;
  trackingLost: number;
  expectedToday: number;
  patrolPercent: number | null;
  openAlerts: number;
}

// ── API → worker (Redis Stream, spec §15) ───────────────────────────────────────────────────────────

/** Redis Stream the API appends accepted batches to (namespaced like every key, spec §7). */
export const PING_STREAM_KEY = "guardops:pings";
export const PING_STREAM_GROUP = "ingest";

/** One accepted batch, already dated and checked by the API. */
export const PingStreamEntry = z.object({
  tenantId: z.uuid(),
  guardId: z.uuid(),
  assignmentId: z.uuid(),
  siteId: z.uuid(),
  batchId: z.uuid(),
  acceptedAt: z.iso.datetime(),
  points: z
    .array(
      z.object({
        seq: z.number().int().min(0).max(99),
        t: z.iso.datetime(),
        lat: Lat,
        lon: Lon,
        acc: z.number().min(0),
        speed: z.number().min(0).nullable(),
        battery: z.number().int().min(0).max(100).nullable(),
        mock: z.boolean(),
      }),
    )
    .min(1)
    .max(MAX_PINGS_PER_BATCH),
});
export type PingStreamEntry = z.infer<typeof PingStreamEntry>;

/** Redis hash per company with each on-duty guard's latest position (map first load, spec §15). */
export const liveHashKey = (tenantId: string) => `guardops:live:${tenantId}`;

/** Socket.IO rooms (spec §4: tenant-scoped rooms): everyone allowed all sites, or one site. */
export const liveRooms = {
  tenant: (tenantId: string) => `live:t:${tenantId}`,
  site: (tenantId: string, siteId: string) => `live:s:${tenantId}:${siteId}`,
} as const;
/** Redis key prefix shared by the API's Socket.IO adapter and the worker's emitter. */
export const LIVE_SOCKET_KEY = "guardops:socket.io";
/** Sorted set of shifts the presence sweep must look at (score = when). */
export const PRESENCE_DUE_KEY = "guardops:presence:due";
/** Version of the "location during shifts" consent text in the guard app (spec §16). */
export const TRACKING_CONSENT_VERSION = 1;

/** Today page (spec §12.2): every shift of the day with its live status and patrol %. */
export const TodayQuery = z.object({
  /** The company's calendar day, YYYY-MM-DD (default: today in the company's time zone). */
  day: z.iso.date().optional(),
  siteId: z.uuid().optional(),
  status: z.enum(["ok", "warn", "danger", "idle"]).optional(),
  q: z.string().trim().max(80).optional(),
  page: z.coerce.number().int().min(1).max(1000).default(1),
});
export type TodayQuery = z.infer<typeof TodayQuery>;

export interface TodayRow {
  assignmentId: string;
  guardId: string;
  guardName: string;
  siteId: string;
  siteName: string;
  postName: string | null;
  startAt: string;
  endAt: string;
  assignmentStatus: string;
  clockedInAt: string | null;
  clockedOutAt: string | null;
  lateMinutes: number | null;
  zone: ZoneState | null;
  tracking: TrackingState | null;
  lastSeenAt: string | null;
  battery: number | null;
  status: UiStatus;
  reason: PinReason;
  patrol: { done: number; expected: number; percent: number | null } | null;
}

export interface TodayPage {
  day: string;
  items: TodayRow[];
  total: number;
  pageSize: number;
  counts: Record<UiStatus, number>;
}
