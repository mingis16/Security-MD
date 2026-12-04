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
import { Lat, Lon, type GeoPolygon, type Position } from "./sites";

/** Event types the guard app can send in Phase 3. The rest of ATTENDANCE_EVENT_TYPES come later. */
export const GUARD_EVENT_TYPES = ["CLOCK_IN", "CLOCK_OUT", "SOS"] as const;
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
export const GuardEventPayload = z.object({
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
] as const;
export type VerificationReason = (typeof VERIFICATION_REASONS)[number];

export const HARD_REJECT_REASONS: ReadonlySet<VerificationReason> = new Set([
  "BAD_SIGNATURE",
  "DEVICE_NOT_BOUND",
  "DEVICE_REVOKED",
  "MOCK_LOCATION",
]);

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
}

export interface GuardToday {
  serverTime: string;
  company: { name: string; logoUrl: string | null; primaryColor: string | null };
  guard: { id: string; fullName: string; preferredLanguage: string };
  strictness: "standard" | "strict" | "maximum";
  selfieRequired: boolean;
  boundaryBufferM: number;
  /** The shift to act on now (on duty, or the next one to start), then later ones today/tomorrow. */
  current: GuardShiftCard | null;
  next: GuardShiftCard[];
  minAppVersion: string;
}

export interface GuardHelp {
  supervisor: { name: string; phone: string } | null;
  companyPhone: string | null;
}

/** Photo/biometric consent recorded at activation (spec §9.4). Version bumps if the text changes. */
export const PHOTO_CONSENT_VERSION = 1;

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
