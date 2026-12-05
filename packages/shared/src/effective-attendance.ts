/**
 * Final clock-in/out times for one shift assignment (spec §9.8): the raw events are never changed.
 * Reviews (approve/reject a flagged event) and corrections (set or clear a time, with a reason) are
 * separate append-only rows, and this ONE function turns them into the times used everywhere: the
 * schedule status, minutes late/early, reports, and the pay engine in Phase 8.
 */
import { z } from "zod";

export const REVIEW_OUTCOMES = ["approved", "rejected"] as const;
export type ReviewOutcome = (typeof REVIEW_OUTCOMES)[number];

export const CORRECTION_KINDS = ["set_in", "set_out", "clear_in", "clear_out"] as const;
export type CorrectionKind = (typeof CORRECTION_KINDS)[number];

const Reason = z
  .string()
  .trim()
  .min(3, "Write a short reason")
  .max(500, "Keep the reason under 500 characters");

/** POST /v1/attendance/:eventId/review — a reason is required to reject (it is a correction). */
export const ReviewRequest = z
  .object({ outcome: z.enum(REVIEW_OUTCOMES), note: z.string().trim().max(500).optional() })
  .refine((r) => r.outcome === "approved" || (r.note?.length ?? 0) >= 3, {
    message: "Write a short reason",
    path: ["note"],
  });
export type ReviewRequest = z.infer<typeof ReviewRequest>;

/** POST /v1/attendance/reviews — approve many at once (rejecting is always one by one, with a reason). */
export const BulkApproveRequest = z.object({
  eventIds: z.array(z.uuid()).min(1).max(100),
  note: z.string().trim().max(500).optional(),
});

/** POST /v1/staff/:id/reference-photo/review */
export const ReferencePhotoReviewRequest = ReviewRequest;

/** POST /v1/assignments/:id/corrections — only OWNER/ADMIN/OPS_MANAGER (DECISIONS D-042). */
export const CorrectionRequest = z
  .object({
    kind: z.enum(CORRECTION_KINDS),
    time: z.iso.datetime({ offset: true }).nullable().optional(),
    reason: Reason,
  })
  .refine((c) => (c.kind.startsWith("set_") ? !!c.time : !c.time), {
    message: "Pick a time",
    path: ["time"],
  });
export type CorrectionRequest = z.infer<typeof CorrectionRequest>;

export interface EffectiveEvent {
  id: string;
  type: "CLOCK_IN" | "CLOCK_OUT" | string;
  trustedTime: Date;
  decision: "accepted" | "flagged" | "rejected";
  /** Latest review, if any. */
  review: ReviewOutcome | null;
}

export interface EffectiveCorrection {
  kind: CorrectionKind;
  time: Date | null;
  createdAt: Date;
}

export interface EffectiveTime {
  time: Date;
  /** Where the time comes from: a guard event, or a manager's correction. */
  source: "event" | "correction";
  eventId: string | null;
}

export interface EffectiveAttendance {
  clockIn: EffectiveTime | null;
  clockOut: EffectiveTime | null;
  /** What the events alone say (before corrections), so reports can show both. */
  original: { clockIn: Date | null; clockOut: Date | null };
  corrected: boolean;
  lateMinutes: number | null;
  earlyLeaveMinutes: number | null;
  /** on_duty / completed when clocked; null = no attendance yet (keep the planned status). */
  status: "on_duty" | "completed" | null;
}

/**
 * An event counts unless it was rejected — by the server (hard reject) or by a person (review).
 * Flagged events count provisionally (spec §9: "accepted provisionally").
 */
export function eventCounts(e: EffectiveEvent): boolean {
  if (e.decision === "rejected") return false;
  return e.review !== "rejected";
}

const minutes = (ms: number) => Math.max(0, Math.floor(ms / 60_000));

export function effectiveAttendance(args: {
  events: EffectiveEvent[];
  corrections: EffectiveCorrection[];
  shift: { startAt: Date; endAt: Date };
  lateAfterMinutes: number;
}): EffectiveAttendance {
  const counting = args.events.filter(eventCounts);
  const ins = counting
    .filter((e) => e.type === "CLOCK_IN")
    .sort((a, b) => a.trustedTime.getTime() - b.trustedTime.getTime());
  const firstIn = ins[0] ?? null;
  const outs = counting
    .filter(
      (e) =>
        e.type === "CLOCK_OUT" &&
        (!firstIn || e.trustedTime.getTime() >= firstIn.trustedTime.getTime()),
    )
    .sort((a, b) => b.trustedTime.getTime() - a.trustedTime.getTime());
  const lastOut = outs[0] ?? null;

  let clockIn: EffectiveTime | null = firstIn
    ? { time: firstIn.trustedTime, source: "event", eventId: firstIn.id }
    : null;
  let clockOut: EffectiveTime | null = lastOut
    ? { time: lastOut.trustedTime, source: "event", eventId: lastOut.id }
    : null;

  // The latest correction for each side wins (append-only history; earlier ones stay visible).
  const latest = (side: "in" | "out") =>
    args.corrections
      .filter((c) => c.kind.endsWith(`_${side}`))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
  const cin = latest("in");
  const cout = latest("out");
  if (cin)
    clockIn =
      cin.kind === "set_in" && cin.time
        ? { time: cin.time, source: "correction", eventId: null }
        : null;
  if (cout)
    clockOut =
      cout.kind === "set_out" && cout.time
        ? { time: cout.time, source: "correction", eventId: null }
        : null;

  const lateBy = clockIn ? clockIn.time.getTime() - args.shift.startAt.getTime() : null;
  const lateMinutes =
    lateBy === null ? null : lateBy > args.lateAfterMinutes * 60_000 ? minutes(lateBy) : 0;
  const earlyLeaveMinutes = clockOut
    ? minutes(args.shift.endAt.getTime() - clockOut.time.getTime())
    : null;

  return {
    clockIn,
    clockOut,
    original: { clockIn: firstIn?.trustedTime ?? null, clockOut: lastOut?.trustedTime ?? null },
    corrected: !!cin || !!cout,
    lateMinutes,
    earlyLeaveMinutes,
    status: clockOut ? "completed" : clockIn ? "on_duty" : null,
  };
}
