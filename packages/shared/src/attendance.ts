/**
 * Clock in / out, SOS and the offline queue (spec §9, §12.1). Shared by the guard app (which builds and
 * signs events) and the API (which checks them and decides).
 *
 * The phone is untrusted (§9): it sends raw readings — location, accuracy, mock flag, device clock,
 * time since boot, selfie hash, liveness result — and the server works out the time and the verdict.
 *
 * Signing: the app signs the exact UTF-8 bytes of `payload` (a JSON string) with the device's hardware
 * key (ECDSA P-256 / SHA-256, DER signature, base64). The server verifies those same bytes before it
 * parses them, so no "canonical JSON" rules are needed on either side.
 */
import { z } from "zod";
import { PatrolPayload } from "./patrol";
import { Lat, Lon, type GeoPolygon, type Position } from "./sites";

/**
 * Event types the guard app can send (Phase 3: clock + SOS; Phase 5: PATROL; Phase 6: PRESENCE_CHECK,
 * the answer to a random "Are you there?" check; Phase 7: WELLNESS_ACK, "I'm safe"). Zone and tracking events are worked out by the server.
 */
export const GUARD_EVENT_TYPES = [
  "CLOCK_IN",
  "CLOCK_OUT",
  "SOS",
  "PATROL",
  "PRESENCE_CHECK",
  "WELLNESS_ACK",
] as const;
export const GuardEventType = z.enum(GUARD_EVENT_TYPES);
export type GuardEventType = z.infer<typeof GuardEventType>;

export const LIVENESS_CHALLENGES = ["blink", "turn_left", "turn_right", "smile"] as const;
export const LivenessChallenge = z.enum(LIVENESS_CHALLENGES);
export type LivenessChallenge = z.infer<typeof LivenessChallenge>;

/** What the phone measured. `fixTime` is the GNSS fix time (ms since 1970) as the OS reports it. */
export const EventLocation = z.object({
  lat: Lat,
  lon: Lon,
  accuracyM: z.number().min(0).max(100_000),
  fixTime: z.number().int().min(0).nullable(),
  mocked: z.boolean(),
});
export type EventLocation = z.infer<typeof EventLocation>;

export const EventSelfie = z.object({
  /** Made on the phone (UUID), so the photo can be named before the phone is online. */
  photoId: z.uuid(),
  /** SHA-256 of the JPEG bytes, hex. Ties the signed event to exactly this photo. */
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  challenge: LivenessChallenge,
  passed: z.boolean(),
});
export type EventSelfie = z.infer<typeof EventSelfie>;

/** Monotonic clock reading: time since the phone was switched on, and which "switch-on" it was. */
export const DeviceClock = z.object({
  bootId: z.string().min(1).max(64),
  elapsedMs: z.number().int().min(0),
});
export type DeviceClock = z.infer<typeof DeviceClock>;

/** The signed body of one event. */
export const GuardEventPayload = z
  .object({
    v: z.literal(1),
    /** UUID made on the phone; also the idempotency key (sending twice stores once). */
    id: z.uuid(),
    type: GuardEventType,
    deviceId: z.uuid(),
    /** The shift the guard is clocking for (null for SOS outside a shift). */
    assignmentId: z.uuid().nullable(),
    /** The phone's wall clock (ISO 8601). Only used to spot a wrong phone clock — never trusted. */
    clientTime: z.iso.datetime({ offset: true }),
    clock: DeviceClock,
    location: EventLocation.nullable(),
    selfie: EventSelfie.nullable(),
    /** True if the phone had no connection when the event happened. */
    offline: z.boolean(),
    appVersion: z.string().max(40),
    /**
     * The post's QR poster, scanned at clock-in (Phase 4, spec §9.6). Required at Maximum strictness;
     * at other levels it is the fallback when GPS is weak. Supporting evidence only, never proof alone.
     */
    qr: z
      .object({ code: z.string().min(1).max(128) })
      .nullable()
      .optional(),
    /** PATROL only (Phase 5, spec §10): the quick report, checkpoint scans, optional photo / voice. */
    patrol: PatrolPayload.nullable().optional(),
    /** PRESENCE_CHECK only (Phase 6, spec §9.7): which check this answers. */
    presence: z.object({ checkId: z.uuid() }).nullable().optional(),
  })
  .refine((e) => (e.type === "PATROL") === !!e.patrol, {
    message: "Patrol details belong to PATROL events only, and PATROL events need them",
    path: ["patrol"],
  })
  .refine((e) => (e.type === "PRESENCE_CHECK") === !!e.presence, {
    message: "Presence check details belong to PRESENCE_CHECK events only, and they need them",
    path: ["presence"],
  });
export type GuardEventPayload = z.infer<typeof GuardEventPayload>;

export const MAX_EVENTS_PER_BATCH = 50;
export const MAX_PAYLOAD_BYTES = 4096;

export const SignedEvent = z.object({
  payload: z.string().min(2).max(MAX_PAYLOAD_BYTES),
  /** base64 DER ECDSA signature (~96 chars). */
  signature: z
    .string()
    .max(200)
    .regex(/^[A-Za-z0-9+/=]*$/),
});
export type SignedEvent = z.infer<typeof SignedEvent>;

export const ClockBatchRequest = z.object({
  /** The phone's monotonic clock right now, so the server can date every queued event. */
  clock: DeviceClock,
  events: z.array(SignedEvent).min(1).max(MAX_EVENTS_PER_BATCH),
});
export type ClockBatchRequest = z.infer<typeof ClockBatchRequest>;

/**
 * Why an event was flagged or rejected. Shown to supervisors in plain words (admin i18n
 * `attendance.reason.*`) and to the guard as a simple icon + sentence.
 */
export const VERIFICATION_REASONS = [
  // hard reject (§9: high-certainty fraud)
  "BAD_SIGNATURE",
  "DEVICE_NOT_BOUND",
  "DEVICE_REVOKED",
  "MOCK_LOCATION",
  // flag for review (§9: ambiguous)
  "OUTSIDE_BOUNDARY",
  "POOR_ACCURACY",
  "NO_LOCATION",
  "TIME_UNVERIFIED",
  "CLOCK_TAMPERED",
  "SELFIE_MISSING",
  "SELFIE_MISMATCH",
  "LIVENESS_FAILED",
  "NO_SHIFT",
  "OUTSIDE_SHIFT_TIME",
  // Phase 4
  "INTEGRITY_FAILED",
  "IMPOSSIBLE_TRAVEL",
  "QR_INVALID",
  "QR_WRONG_SITE",
  "QR_ONLY",
  "QR_MISSING",
  // Phase 5 — patrols (spec §10.4)
  "NOT_ON_DUTY",
  "OUTSIDE_SLOT",
  "CHECKPOINTS_INCOMPLETE",
  "LOW_MOVEMENT",
  "PATROLS_OFF",
] as const;
export type VerificationReason = (typeof VERIFICATION_REASONS)[number];

export const HARD_REJECT_REASONS: ReadonlySet<VerificationReason> = new Set([
  "BAD_SIGNATURE",
  "DEVICE_NOT_BOUND",
  "DEVICE_REVOKED",
  "MOCK_LOCATION",
  "INTEGRITY_FAILED",
]);

/**
 * How much each reason lowers the score (spec §9: every event gets a 0–100 score). The score orders
 * how serious a clock-in looks in "Needs checking"; the decision itself comes from the reason kinds.
 */
export const REASON_PENALTY: Record<VerificationReason, number> = {
  BAD_SIGNATURE: 100,
  DEVICE_NOT_BOUND: 100,
  DEVICE_REVOKED: 100,
  MOCK_LOCATION: 100,
  INTEGRITY_FAILED: 100,
  IMPOSSIBLE_TRAVEL: 50,
  SELFIE_MISMATCH: 50,
  OUTSIDE_BOUNDARY: 40,
  NO_LOCATION: 40,
  SELFIE_MISSING: 40,
  LIVENESS_FAILED: 40,
  QR_INVALID: 40,
  QR_WRONG_SITE: 40,
  NO_SHIFT: 30,
  QR_ONLY: 30,
  QR_MISSING: 30,
  TIME_UNVERIFIED: 25,
  CLOCK_TAMPERED: 25,
  POOR_ACCURACY: 20,
  OUTSIDE_SHIFT_TIME: 20,
  NOT_ON_DUTY: 100,
  OUTSIDE_SLOT: 100,
  CHECKPOINTS_INCOMPLETE: 100,
  PATROLS_OFF: 100,
  LOW_MOVEMENT: 20,
};

export type Decision = "accepted" | "flagged" | "rejected";

export interface Verdict {
  decision: Decision;
  score: number;
  reasons: VerificationReason[];
}

/**
 * The verdict (spec §9): any high-certainty fraud reason ⇒ rejected (score 0); any other reason ⇒
 * flagged — accepted for now, a person checks it; no reasons ⇒ accepted (100). Reasons are
 * de-duplicated and kept in the order found.
 */
export function verdictFor(reasons: Iterable<VerificationReason>): Verdict {
  const list = [...new Set(reasons)];
  if (list.some((r) => HARD_REJECT_REASONS.has(r))) {
    return { decision: "rejected", score: 0, reasons: list };
  }
  const score = Math.max(0, 100 - list.reduce((sum, r) => sum + REASON_PENALTY[r], 0));
  return { decision: list.length ? "flagged" : "accepted", score, reasons: list };
}

/**
 * Patrol ticks (spec §10.4) are stricter than clock-ins: a tick "only works inside the site", so being
 * outside, or having no usable GPS in tick mode, refuses it (the app asks the guard to step outside and
 * try again; nothing is lost). No open slot, not on duty, or missing checkpoints also refuse it.
 */
export const PATROL_HARD_REJECT_REASONS: ReadonlySet<VerificationReason> = new Set([
  ...HARD_REJECT_REASONS,
  "OUTSIDE_BOUNDARY",
  "POOR_ACCURACY",
  "NO_LOCATION",
  "NOT_ON_DUTY",
  "OUTSIDE_SLOT",
  "CHECKPOINTS_INCOMPLETE",
  "PATROLS_OFF",
]);

export function patrolVerdictFor(reasons: Iterable<VerificationReason>): Verdict {
  const list = [...new Set(reasons)];
  if (list.some((r) => PATROL_HARD_REJECT_REASONS.has(r))) {
    return { decision: "rejected", score: 0, reasons: list };
  }
  const score = Math.max(0, 100 - list.reduce((sum, r) => sum + REASON_PENALTY[r], 0));
  return { decision: list.length ? "flagged" : "accepted", score, reasons: list };
}

// ── Location evidence (spec §9.1, §9.6) ─────────────────────────────────────────────────────────────

export interface LocationEvidence {
  /** Event location, or null when the phone had no fix. */
  location: { accuracyM: number; mocked: boolean } | null;
  /** Metres outside the site boundary (0 = inside); null without a location or a site. */
  distanceM: number | null;
  accuracyThresholdM: number;
  boundaryBufferM: number;
  /** Result of looking up a scanned QR code; null when none was scanned. */
  qr: "valid" | "invalid" | "wrong_site" | null;
  /** Maximum strictness needs a QR scan at clock-in/out. */
  qrRequired: boolean;
}

/**
 * Location-related reasons for a clock-in/out. A valid QR scan stands in for a missing or weak GPS
 * fix, but only as supporting evidence: such an event is flagged QR_ONLY (and always needs a selfie,
 * checked by the caller). A mock location is always a hard reject.
 */
export function locationReasons(e: LocationEvidence): VerificationReason[] {
  const out: VerificationReason[] = [];
  if (e.location?.mocked) out.push("MOCK_LOCATION");
  if (e.qr === "invalid") out.push("QR_INVALID");
  if (e.qr === "wrong_site") out.push("QR_WRONG_SITE");
  if (e.qrRequired && e.qr === null) out.push("QR_MISSING");
  const weak = !e.location || e.location.accuracyM > e.accuracyThresholdM;
  if (weak && e.qr === "valid") {
    out.push("QR_ONLY");
    return out;
  }
  if (!e.location) {
    out.push("NO_LOCATION");
    return out;
  }
  if (e.location.accuracyM > e.accuracyThresholdM) out.push("POOR_ACCURACY");
  if (e.distanceM !== null && e.distanceM > e.boundaryBufferM) out.push("OUTSIDE_BOUNDARY");
  return out;
}

/** Default "impossible travel" speed (spec §9.1). */
export const DEFAULT_MAX_SPEED_KMH = 150;

/**
 * True when getting from the previous known point to this one would need an unrealistic speed
 * (spec §9.1). GPS error is forgiven: the distance is reduced by both accuracies first, and very
 * short gaps (< 60 s) only count if the jump is huge (> 2 km after the reduction).
 */
export function impossibleTravel(args: {
  distanceM: number;
  accuracyM: number;
  previousAccuracyM: number;
  seconds: number;
  maxSpeedKmh: number;
}): boolean {
  const d = Math.max(0, args.distanceM - args.accuracyM - args.previousAccuracyM);
  if (d === 0) return false;
  const secs = Math.abs(args.seconds);
  if (secs < 60) return d > 2000;
  return d / 1000 / (secs / 3600) > args.maxSpeedKmh;
}

/**
 * Random check (spec §9.4: "random sampling of a configurable percentage of clock-ins"). `roll` is a
 * uniform integer 0–9999 from a CSPRNG, so the result can't be predicted or replayed by the phone.
 */
export function sampledForReview(percent: number, roll: number): boolean {
  return roll < Math.round(percent * 100);
}

/** Per-event result. `duplicate` = already stored earlier (safe to drop from the phone's queue). */
export const EVENT_RESULT_STATUSES = [
  "accepted",
  "flagged",
  "rejected",
  "duplicate",
  "invalid",
] as const;
export type EventResultStatus = (typeof EVENT_RESULT_STATUSES)[number];

export interface EventResult {
  id: string | null;
  status: EventResultStatus;
  reasons: VerificationReason[];
  trustedTime: string | null;
}

export interface ClockBatchResponse {
  serverTime: string;
  results: EventResult[];
}

// ── Time (spec §9.5: never trust the device clock) ───────────────────────────────────────────────────

export const CLOCK_TAMPER_TOLERANCE_MS = 2 * 60_000;
/** GNSS / anchor times further than this from "now" are not believable. */
export const MAX_EVENT_AGE_MS = 14 * 86_400_000;

export interface TimeAnchor {
  bootId: string;
  elapsedMs: number;
  serverTime: Date;
}

export interface TrustedTime {
  time: Date;
  source: "server" | "monotonic_anchor" | "gnss" | "unverified";
}

/**
 * Works out when an event really happened (spec §9.5).
 * 1. Same boot as the phone's clock in this request ⇒ `now − (clock.elapsed − event.elapsed)`.
 *    An event sent the moment it happened has a difference of ~0 ⇒ source "server".
 * 2. Different boot but the server holds an anchor for the event's boot ⇒ anchor-based.
 * 3. Else the GNSS fix time, if believable.
 * 4. Else unverified: the server receive time is used and the event is flagged.
 */
export function computeTrustedTime(args: {
  now: Date;
  batchClock: DeviceClock;
  event: { clock: DeviceClock; location: EventLocation | null };
  anchor: TimeAnchor | null;
  /** Below this gap, "same boot" counts as live (sent immediately). */
  liveWindowMs?: number;
}): TrustedTime {
  const { now, batchClock, event, anchor } = args;
  const live = args.liveWindowMs ?? 30_000;
  const believable = (t: Date) =>
    t.getTime() <= now.getTime() + 60_000 && now.getTime() - t.getTime() <= MAX_EVENT_AGE_MS;

  if (event.clock.bootId === batchClock.bootId && event.clock.elapsedMs <= batchClock.elapsedMs) {
    const gap = batchClock.elapsedMs - event.clock.elapsedMs;
    const t = new Date(now.getTime() - gap);
    if (believable(t))
      return { time: gap <= live ? now : t, source: gap <= live ? "server" : "monotonic_anchor" };
  }
  if (anchor && anchor.bootId === event.clock.bootId) {
    const t = new Date(anchor.serverTime.getTime() + (event.clock.elapsedMs - anchor.elapsedMs));
    if (believable(t)) return { time: t, source: "monotonic_anchor" };
  }
  const fix = event.location?.fixTime;
  if (fix != null) {
    const t = new Date(fix);
    if (believable(t)) return { time: t, source: "gnss" };
  }
  return { time: now, source: "unverified" };
}

/** The phone clock is more than 2 minutes away from the trusted time (spec §9.5). */
export function clockTampered(clientTime: string, trusted: TrustedTime): boolean {
  if (trusted.source === "unverified") return false;
  return (
    Math.abs(new Date(clientTime).getTime() - trusted.time.getTime()) > CLOCK_TAMPER_TOLERANCE_MS
  );
}

// ── Distance to a site (used by the app for the grey "Too far" button; the server uses PostGIS) ───

/** True if the point is inside the ring (ray casting; ring is closed). */
export function pointInRing(p: Position, ring: Position[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]!;
    const [xj, yj] = ring[j]!;
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi)
      inside = !inside;
  }
  return inside;
}

/**
 * Metres from a point to the nearest edge of a site boundary; 0 when inside. Uses a flat projection
 * around the point (fine for site-sized distances, < 1% off within a few km).
 */
export function distanceToPolygonM(p: Position, polygon: GeoPolygon): number {
  const ring = polygon.coordinates[0]!;
  if (pointInRing(p, ring)) return 0;
  // Metres per degree at this latitude (WGS 84 series).
  const phi = (p[1] * Math.PI) / 180;
  const mPerDegLat = 111_132.92 - 559.82 * Math.cos(2 * phi) + 1.175 * Math.cos(4 * phi);
  const mPerDegLon = 111_412.84 * Math.cos(phi) - 93.5 * Math.cos(3 * phi);
  const xy = (c: Position): [number, number] => [
    (c[0] - p[0]) * mPerDegLon,
    (c[1] - p[1]) * mPerDegLat,
  ];
  let best = Infinity;
  for (let i = 0; i < ring.length - 1; i++) {
    const [ax, ay] = xy(ring[i]!);
    const [bx, by] = xy(ring[i + 1]!);
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2));
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}

// ── App version (force update, spec §12.1) ──────────────────────────────────────────────────────────

/** Compares "1.2.10" with "1.3.0" numerically. Missing parts count as 0; junk counts as 0.0.0. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) =>
    (/^\d+(\.\d+)*/.exec(v.trim())?.[0] ?? "0").split(".").map((n) => Number(n));
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

export const HEADER_APP_VERSION = "x-app-version";

/** Public: the app asks this before sign-in, so even a signed-out old app learns it must update. */
export interface AppConfig {
  minGuardAppVersion: string;
  serverTime: string;
}

// ── Guard "today" screen (GET /v1/me/today) ────────────────────────────────────────────────────────

export interface GuardShiftCard {
  assignmentId: string;
  shiftId: string;
  status: string;
  startAt: string;
  endAt: string;
  isSecondary: boolean;
  site: {
    id: string;
    name: string;
    address: string | null;
    timezone: string;
    boundary: GeoPolygon;
    center: Position;
    accuracyThresholdM: number;
  };
  post: { id: string; name: string; instructions: string | null } | null;
  clockedInAt: string | null;
  clockedOutAt: string | null;
  /** Patrols for this shift (Phase 5); null when patrols are off. */
  patrol: GuardPatrolInfo | null;
}

export interface GuardPatrolInfo {
  intervalMinutes: number;
  earlyWindowMinutes: number;
  graceMinutes: number;
  mode: "tick" | "checkpoints";
  note: "optional" | "required_on_issue";
  photoNotes: boolean;
  voiceNotes: boolean;
  /** Counting slots (before the guard clocks in this is a preview from the schedule). */
  first: number;
  last: number;
  completed: number[];
  late: number[];
  missed: number[];
  /** Checkpoint mode: the post's route, in order. */
  checkpoints: { id: string; label: string; order: number }[];
}

export interface GuardToday {
  serverTime: string;
  company: { name: string; logoUrl: string | null; primaryColor: string | null };
  guard: { id: string; fullName: string; preferredLanguage: string };
  strictness: "standard" | "strict" | "maximum";
  selfieRequired: boolean;
  /** Maximum strictness: scan the post's QR poster at clock-in/out (Phase 4). */
  qrRequired: boolean;
  /** The guard's registered face photo (Phase 4): "none"/"rejected" ⇒ the app asks for a new one. */
  referencePhoto: ReferencePhotoStatus;
  boundaryBufferM: number;
  /** The shift to act on now (on duty, or the next one to start), then later ones today/tomorrow. */
  current: GuardShiftCard | null;
  next: GuardShiftCard[];
  minAppVersion: string;
  /** Live tracking during shifts (Phase 6, spec §9.7, §12.1). */
  tracking: GuardTrackingInfo;
  /** Photo consent version this guard agreed to (null = never); the app asks again when older. */
  photoConsentVersion: number | null;
  /** "Are you safe?" checks while on duty (Phase 7, spec §12.1); null when the company has them off. */
  wellness: { everyMinutes: number; answerMinutes: number; lastAt: string | null } | null;
  /** The guard's SOS from the last 2 hours, and who saw it (Phase 7: "Help is coming"). */
  sos: {
    alertId: string;
    at: string;
    acknowledgedAt: string | null;
    acknowledgedByName: string | null;
  } | null;
}

export interface GuardTrackingInfo {
  /** The company tracks guards during shifts (Settings → Shift rules). */
  enabled: boolean;
  uploadEverySeconds: number;
  /** Warn the guard on the phone when outside the site, during the grace time. */
  warnOutside: boolean;
  graceMinutes: number;
  /** Consent version this guard agreed to (null = never); the app asks again when it is older. */
  consentVersion: number | null;
  /** Tracking was lost on a recent shift: the app shows the battery-saver guide again. */
  lostRecently: boolean;
}

export interface GuardHelp {
  supervisor: { name: string; phone: string } | null;
  companyPhone: string | null;
}

/**
 * Photo/biometric consent recorded at activation (spec §9.4). Version bumps if the text changes.
 * v2 (Phase 8, D-093): the text also says the company's clients may see the clock-in photo. Guards who
 * agreed to v1 are asked again in the app; until they agree, clients never see their photo.
 */
export const PHOTO_CONSENT_VERSION = 2;
/** First consent version that tells guards clients may see their clock-in photo. */
export const PHOTO_CONSENT_CLIENTS_VERSION = 2;

export const DevicePublicKey = z
  .string()
  .min(80)
  .max(400)
  .regex(/^[A-Za-z0-9+/=]+$/, "Expected a base64 SPKI public key");

export const SelfieUploadRequest = z.object({
  photoId: z.uuid(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

/** Selfies are ~640 px JPEGs, target < 100 KB (§9.4); anything over this is refused. */
export const MAX_SELFIE_BYTES = 300_000;

// ── Registered face photo (Phase 4, spec §9.4; DECISIONS D-041) ──────────────────────────────────────

export const REFERENCE_PHOTO_STATUSES = ["none", "pending", "approved", "rejected"] as const;
export type ReferencePhotoStatus = (typeof REFERENCE_PHOTO_STATUSES)[number];

/** POST /v1/me/reference-photo — after uploading through POST /v1/me/selfies. */
export const ReferencePhotoRequest = z.object({
  photoId: z.uuid(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

/** Registered photos of guards who left are deleted this many days after they leave. */
export const REFERENCE_PHOTO_KEEP_AFTER_LEAVING_DAYS = 30;

// ── Device integrity (Phase 4, spec §9.3; DECISIONS D-040) ───────────────────────────────────────────

export const INTEGRITY_STATUSES = ["unchecked", "passed", "failed"] as const;
export type IntegrityStatus = (typeof INTEGRITY_STATUSES)[number];

/** The app re-checks the phone about once a day when it is online. */
export const INTEGRITY_RECHECK_MS = 24 * 3600_000;

/** POST /v1/me/integrity — `nonce` comes from POST /v1/me/integrity/nonce (valid 10 minutes). */
export const IntegrityReport = z.discriminatedUnion("outcome", [
  z.object({
    outcome: z.literal("token"),
    nonce: z.string().min(16).max(500),
    token: z.string().min(10).max(20_000),
  }),
  /** The phone could not get a token (no Google Play services, no network, iPhone…). Recorded only. */
  z.object({ outcome: z.literal("unavailable"), error: z.string().max(200) }),
]);
export type IntegrityReport = z.infer<typeof IntegrityReport>;

export interface IntegrityResult {
  status: IntegrityStatus;
  checkedAt: string;
  /** True while the server has no Google credentials (STUB): the check is recorded, not enforced. */
  stub: boolean;
}
