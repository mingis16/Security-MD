/**
 * Patrol slots (spec §10.2) — one pure calculator used by the API, worker, admin and guard app.
 * Slots are never stored one by one: slot k (1-based) is due at `start + k × interval` while due < end.
 * Bit k−1 of the 128-bit maps on `patrol_status` belongs to slot k.
 */
import { z } from "zod";

/** Bitmap width for patrol_status slot maps (§10.5): covers 24 h at 15-minute intervals. */
export const PATROL_MAX_SLOTS = 128 as const;

const MIN = 60_000;

export interface SlotConfig {
  /** Scheduled shift start and end (the plan, not the clock-in). */
  startAt: Date;
  endAt: Date;
  intervalMinutes: number;
  earlyWindowMinutes: number;
  graceMinutes: number;
}

/** How many slots the scheduled shift has (capped at 128). A 12 h shift at 30 min = 23. */
export function slotCount(c: Pick<SlotConfig, "startAt" | "endAt" | "intervalMinutes">): number {
  const span = c.endAt.getTime() - c.startAt.getTime();
  const step = c.intervalMinutes * MIN;
  if (span <= 0 || step <= 0) return 0;
  // k × step < span  ⇔  k < span / step
  return Math.min(PATROL_MAX_SLOTS, Math.max(0, Math.ceil(span / step) - 1));
}

export function slotDue(c: Pick<SlotConfig, "startAt" | "intervalMinutes">, k: number): Date {
  return new Date(c.startAt.getTime() + k * c.intervalMinutes * MIN);
}

export interface SlotWindow {
  slot: number;
  due: Date;
  /** Can tick from here (due − early). */
  opensAt: Date;
  /** Counts as on time until here (due + grace). */
  onTimeUntil: Date;
  /** After this the slot is missed: the next slot's window opens (due + interval − early). */
  closesAt: Date;
}

export function slotWindow(c: SlotConfig, k: number): SlotWindow {
  const due = slotDue(c, k);
  const t = due.getTime();
  return {
    slot: k,
    due,
    opensAt: new Date(t - c.earlyWindowMinutes * MIN),
    onTimeUntil: new Date(t + c.graceMinutes * MIN),
    closesAt: new Date(t + (c.intervalMinutes - c.earlyWindowMinutes) * MIN),
  };
}

/**
 * Which slot a tick at time `t` belongs to, and whether it's on time. The server derives this from
 * the trusted time; the phone's idea of the slot is only a hint (spec §10.2). Null = no open window.
 */
export function slotAt(
  c: SlotConfig,
  t: Date,
): { slot: number; status: "ON_TIME" | "LATE" } | null {
  const n = slotCount(c);
  const step = c.intervalMinutes * MIN;
  // Windows tile time: slot k owns [due_k − early, due_{k+1} − early).
  const k = Math.floor((t.getTime() - c.startAt.getTime() + c.earlyWindowMinutes * MIN) / step);
  if (k < 1 || k > n) return null;
  const w = slotWindow(c, k);
  if (t < w.opensAt || t >= w.closesAt) return null;
  return { slot: k, status: t <= w.onTimeUntil ? "ON_TIME" : "LATE" };
}

/**
 * The slots that count for this guard (spec §10.2): slots due before the clock-in don't count (lateness
 * is already in pay), and slots due after an early clock-out don't either (early leave is already in
 * pay, D-052). Returns an empty range (first > last) when none count.
 */
export function countingRange(
  c: SlotConfig,
  clockIn: Date | null,
  clockOut: Date | null,
): { first: number; last: number } {
  const n = slotCount(c);
  if (!clockIn || n === 0) return { first: 1, last: 0 };
  let first = 1;
  while (first <= n && slotDue(c, first) < clockIn) first++;
  let last = n;
  if (clockOut) while (last >= first && slotDue(c, last) > clockOut) last--;
  return { first, last };
}

/** Bitmap helpers: slots as 1-based numbers ⇄ 128-char '0'/'1' strings (Postgres bit(128)). */
export function bitsToSlots(bits: string | null | undefined): number[] {
  const out: number[] = [];
  if (!bits) return out;
  for (let i = 0; i < bits.length; i++) if (bits[i] === "1") out.push(i + 1);
  return out;
}

export function slotsToBits(slots: Iterable<number>): string {
  const a = new Array<string>(PATROL_MAX_SLOTS).fill("0");
  for (const s of slots) if (s >= 1 && s <= PATROL_MAX_SLOTS) a[s - 1] = "1";
  return a.join("");
}

export type DotStatus = "ON_TIME" | "LATE" | "MISSED" | "UPCOMING" | "DUE" | "NOT_COUNTED";

/**
 * The timeline (spec §10.6): one entry per slot, from the shift's single patrol_status row.
 * DUE = window open now; UPCOMING = later; NOT_COUNTED = before clock-in / after clock-out.
 */
export function patrolTimeline(
  c: SlotConfig,
  s: { first: number; last: number; completed: string; late: string; missed: string },
  now: Date,
): { slot: number; due: Date; status: DotStatus }[] {
  const done = new Set(bitsToSlots(s.completed));
  const late = new Set(bitsToSlots(s.late));
  const missed = new Set(bitsToSlots(s.missed));
  const out: { slot: number; due: Date; status: DotStatus }[] = [];
  for (let k = 1; k <= slotCount(c); k++) {
    const w = slotWindow(c, k);
    let status: DotStatus;
    if (k < s.first || k > s.last) status = "NOT_COUNTED";
    else if (done.has(k)) status = late.has(k) ? "LATE" : "ON_TIME";
    else if (missed.has(k) || now >= w.closesAt) status = "MISSED";
    else if (now >= w.opensAt) status = "DUE";
    else status = "UPCOMING";
    out.push({ slot: k, due: w.due, status });
  }
  return out;
}

/**
 * Slots that are past their window, counted, and neither done nor already marked missed — what the
 * worker marks as missed now (spec §10.5). Also returns when to look again (the next pending close).
 */
export function newlyMissed(
  c: SlotConfig,
  s: { first: number; last: number; completed: string; missed: string },
  now: Date,
): { missed: number[]; nextCheckAt: Date | null } {
  const done = new Set(bitsToSlots(s.completed));
  const already = new Set(bitsToSlots(s.missed));
  const missed: number[] = [];
  let nextCheckAt: Date | null = null;
  for (let k = s.first; k <= s.last; k++) {
    if (done.has(k) || already.has(k)) continue;
    const close = slotWindow(c, k).closesAt;
    if (close <= now) missed.push(k);
    else {
      nextCheckAt = close;
      break;
    }
  }
  return { missed, nextCheckAt };
}

/** Missed slots in a row, counting back from slot `upTo`. */
export function missedStreak(missedBits: string, upTo: number): number {
  const missed = new Set(bitsToSlots(missedBits));
  let n = 0;
  for (let k = upTo; k >= 1 && missed.has(k); k--) n++;
  return n;
}

/** Completion % shown everywhere (spec §10.6): completed ÷ expected so far. */
export function completionPercent(completed: number, expected: number): number | null {
  return expected > 0 ? Math.round((100 * completed) / expected) : null;
}

/** Colour of a completion % (spec §10.6: green ≥ 90, amber 70–89, red < 70). */
export function completionStatus(pct: number | null): "ok" | "warn" | "danger" | "idle" {
  if (pct === null) return "idle";
  return pct >= 90 ? "ok" : pct >= 70 ? "warn" : "danger";
}

// ── quick-report issue chips (spec §10.3) ────────────────────────────────────────────────────────
/** Order = bit position in `patrol_logs.issue_codes` (a smallint bitmask). Never reorder. */
export const PATROL_ISSUES = ["light", "door", "suspicious", "damage", "fire", "other"] as const;
export const PatrolIssue = z.enum(PATROL_ISSUES);
export type PatrolIssue = z.infer<typeof PatrolIssue>;
/** These alert the supervisor at high priority; the rest at low priority. */
export const HIGH_PRIORITY_ISSUES: ReadonlySet<PatrolIssue> = new Set(["suspicious", "fire"]);

export function issuesToMask(issues: readonly PatrolIssue[]): number {
  return issues.reduce((m, i) => m | (1 << PATROL_ISSUES.indexOf(i)), 0);
}
export function maskToIssues(mask: number): PatrolIssue[] {
  return PATROL_ISSUES.filter((_, i) => (mask & (1 << i)) !== 0);
}

export const PATROL_NOTE_MAX = 280;
export const PATROL_VOICE_MAX_SECONDS = 30;
export const PATROL_VOICE_MAX_BYTES = 600_000;
/** Patrol photos and voice notes are deleted after this many days (D-055). The tick row stays. */
export const PATROL_MEDIA_KEEP_DAYS = 90;

/** What the phone sends with a PATROL event (inside the signed payload). */
export const PatrolPayload = z.object({
  /** The phone's idea of the slot — a hint only; the server derives the slot from trusted time. */
  slotHint: z.number().int().min(1).max(PATROL_MAX_SLOTS).nullable(),
  issues: z.array(PatrolIssue).max(PATROL_ISSUES.length).default([]),
  note: z.string().trim().max(PATROL_NOTE_MAX).nullable().default(null),
  /** Checkpoint mode: every QR code scanned this round, with the boot-clock time of each scan. */
  checkpoints: z
    .array(z.object({ code: z.string().min(1).max(128), elapsedMs: z.number().int().min(0) }))
    .max(20)
    .default([]),
  photo: z
    .object({ photoId: z.uuid(), sha256: z.string().regex(/^[0-9a-f]{64}$/) })
    .nullable()
    .default(null),
  voice: z
    .object({
      voiceId: z.uuid(),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      seconds: z
        .number()
        .min(0)
        .max(PATROL_VOICE_MAX_SECONDS + 1),
    })
    .nullable()
    .default(null),
});
export type PatrolPayload = z.infer<typeof PatrolPayload>;

// ── voice note upload (guard app) ────────────────────────────────────────────────────────────────
export const VoiceUploadRequest = z.object({
  voiceId: z.uuid(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type VoiceUploadRequest = z.infer<typeof VoiceUploadRequest>;

// ── admin views (spec §10.6) ─────────────────────────────────────────────────────────────────────

/**
 * "So far" completion: done ÷ (done + missed), so a shift that has just started isn't shown as 0 %.
 * The final figure (done ÷ expected) is the same once every slot has closed.
 */
export function soFarPercent(completed: number, missed: number): number | null {
  return completionPercent(completed, completed + missed);
}

export interface PatrolShiftRow {
  assignmentId: string;
  guardId: string;
  guardName: string;
  siteId: string;
  siteName: string;
  postName: string | null;
  startAt: string;
  endAt: string;
  mode: "tick" | "checkpoints";
  expected: number;
  completed: number;
  onTime: number;
  late: number;
  missed: number;
  /** completed ÷ (completed + missed); null before the first slot closes. */
  percent: number | null;
  lastPatrolAt: string | null;
  issues: number;
}

export interface PatrolLogView {
  id: string;
  time: string;
  slot: number | null;
  status: "ON_TIME" | "LATE" | "REFUSED";
  decision: "accepted" | "flagged" | "rejected";
  reasons: string[];
  issues: PatrolIssue[];
  comment: string | null;
  distanceM: number | null;
  accuracyM: number | null;
  checkpoints: number;
  /** Short-lived links; null after the 90-day media purge (D-055). */
  photoUrl: string | null;
  voiceUrl: string | null;
  voiceSeconds: number | null;
}

export interface PatrolShiftDetail {
  shift: PatrolShiftRow;
  intervalMinutes: number;
  earlyWindowMinutes: number;
  graceMinutes: number;
  timeline: { slot: number; due: string; status: DotStatus }[];
  logs: PatrolLogView[];
}

export interface PatrolSummaryRow {
  key: string;
  label: string;
  shifts: number;
  expected: number;
  completed: number;
  late: number;
  missed: number;
  percent: number | null;
}

export interface PatrolIssueItem {
  id: string;
  time: string;
  assignmentId: string | null;
  guardId: string;
  guardName: string;
  siteId: string | null;
  siteName: string | null;
  issues: PatrolIssue[];
  comment: string | null;
  photoUrl: string | null;
  voiceUrl: string | null;
  voiceSeconds: number | null;
}

/** Alert kinds. Phase 5: patrols; Phase 6: live tracking (left site, tracking lost, presence check missed). */
export const ALERT_KINDS = [
  "patrol_missed",
  "patrol_issue",
  "left_site",
  "tracking_lost",
  "presence_missed",
] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

export interface AlertView {
  id: string;
  kind: AlertKind;
  priority: "high" | "low";
  siteId: string | null;
  siteName: string | null;
  guardId: string | null;
  guardName: string | null;
  assignmentId: string | null;
  data: Record<string, unknown>;
  createdAt: string;
  resolvedAt: string | null;
}

/** Dates are site-agnostic instants; the admin app sends the start/end of the day it shows. */
export const PatrolRangeQuery = z
  .object({
    from: z.coerce.date(),
    to: z.coerce.date(),
    site: z.uuid().optional(),
    guard: z.uuid().optional(),
  })
  .refine((q) => q.to > q.from && q.to.getTime() - q.from.getTime() <= 92 * 86_400_000, {
    message: "Choose a range of up to 92 days",
    path: ["to"],
  });
export type PatrolRangeQuery = z.infer<typeof PatrolRangeQuery>;

export const PatrolSummaryQuery = z.object({
  by: z.enum(["site", "guard", "day"]).default("site"),
  /** IANA zone used to group by day (the company's). */
  tz: z.string().max(64).default("UTC"),
});

export const PatrolIssuesQuery = z.object({
  type: PatrolIssue.optional(),
  before: z.coerce.date().optional(),
});
