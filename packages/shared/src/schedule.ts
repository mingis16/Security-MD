/**
 * Scheduling (spec §8 roster_templates/shifts, §12.2 Schedule).
 * - Shift patterns ("roster templates") are expanded into real shifts in the SITE's timezone.
 * - Conflict checks in plain words: overlaps (blocked), second shifts (policy), too little rest and
 *   too many hours (warnings that need "Assign anyway").
 * DECISIONS D-024 (overlaps blocked, second shift = back-to-back) and D-025 (4 weeks ahead).
 */
import { z } from "zod";
import type { ShiftRules } from "./tenant-settings";
import { addDays, daysBetween, LocalDate, LocalTime, weekday, zonedToUtc } from "./time";

/** Shifts are generated this many days ahead (D-025). */
export const ROSTER_HORIZON_DAYS = 28;

export const RosterRule = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("daily") }),
  z.object({
    kind: z.literal("weekdays"),
    /** 0 = Sunday … 6 = Saturday. */
    days: z
      .array(z.number().int().min(0).max(6))
      .min(1, "Pick at least one day")
      .max(7)
      .refine((d) => new Set(d).size === d.length, "Each day once"),
  }),
  z.object({
    kind: z.literal("rotation"),
    /** e.g. 4 days on, 4 days off. */
    onDays: z.number().int().min(1).max(14),
    offDays: z.number().int().min(1).max(14),
    /** The first "on" day of the cycle. */
    anchorDate: LocalDate,
  }),
]);
export type RosterRule = z.infer<typeof RosterRule>;

export const RosterTemplateInput = z
  .object({
    siteId: z.uuid(),
    postId: z.uuid().nullable().optional(),
    name: z.string().trim().min(2, "Please type a name").max(80),
    startTime: LocalTime,
    /** 1 to 24 hours, in steps of 15 minutes. */
    durationMinutes: z
      .number()
      .int()
      .min(60)
      .max(1440)
      .refine((m) => m % 15 === 0, "Use steps of 15 minutes"),
    requiredGuards: z.number().int().min(1).max(20).default(1),
    rule: RosterRule,
    activeFrom: LocalDate,
    activeUntil: LocalDate.nullable().optional(),
    /** Guards who work this pattern; they are put on each new shift automatically. */
    guardIds: z.array(z.uuid()).max(50).default([]),
  })
  .refine((t) => !t.activeUntil || t.activeUntil >= t.activeFrom, {
    message: "The end date must be after the start date",
    path: ["activeUntil"],
  });
export type RosterTemplateInput = z.infer<typeof RosterTemplateInput>;

export const ShiftInput = z.object({
  siteId: z.uuid(),
  postId: z.uuid().nullable().optional(),
  date: LocalDate,
  startTime: LocalTime,
  durationMinutes: z.number().int().min(15).max(1440),
  requiredGuards: z.number().int().min(1).max(20).default(1),
  /** Offer to eligible guards; the first to accept gets it (§12.2 open shifts). */
  isOpen: z.boolean().default(false),
  notes: z.string().trim().max(500).optional(),
});
export type ShiftInput = z.infer<typeof ShiftInput>;

export interface Occurrence {
  /** Local date the shift starts on (site timezone). */
  date: string;
  startAt: Date;
  endAt: Date;
}

/** Does the pattern have a shift starting on this local date? */
export function ruleMatches(rule: RosterRule, date: string): boolean {
  switch (rule.kind) {
    case "daily":
      return true;
    case "weekdays":
      return rule.days.includes(weekday(date));
    case "rotation": {
      const cycle = rule.onDays + rule.offDays;
      const offset = (((daysBetween(rule.anchorDate, date) % cycle) + cycle) % cycle) as number;
      return offset < rule.onDays;
    }
  }
}

/**
 * Real shifts for a pattern between two local dates (inclusive), in the site timezone. Pure: the same
 * inputs always give the same shifts, so generation can be repeated safely (unique per start time).
 */
export function expandRoster(
  t: Pick<RosterTemplateInput, "startTime" | "durationMinutes" | "rule" | "activeFrom"> & {
    activeUntil?: string | null;
  },
  from: string,
  to: string,
  timezone: string,
): Occurrence[] {
  const start = from > t.activeFrom ? from : t.activeFrom;
  const end = t.activeUntil && t.activeUntil < to ? t.activeUntil : to;
  const out: Occurrence[] = [];
  for (let d = start; d <= end; d = addDays(d, 1)) {
    if (!ruleMatches(t.rule, d)) continue;
    const startAt = zonedToUtc(d, t.startTime, timezone);
    out.push({ date: d, startAt, endAt: new Date(startAt.getTime() + t.durationMinutes * 60_000) });
  }
  return out;
}

// ── Conflict checks ─────────────────────────────────────────────────────────────────────────────

export interface TimeRange {
  startAt: Date;
  endAt: Date;
}

export const CONFLICT_CODES = [
  "OVERLAP",
  "SECOND_SHIFT_NOT_ALLOWED",
  "SECOND_SHIFT_NEEDS_APPROVAL",
  "SHORT_REST",
  "TOO_MANY_HOURS",
  "GUARD_SWITCHED_OFF",
] as const;
export type ConflictCode = (typeof CONFLICT_CODES)[number];

export interface Conflict {
  code: ConflictCode;
  /** Plain words (English); the admin app shows a translated message from `code` + `params`. */
  message: string;
  params?: Record<string, number | string>;
}

export interface ConflictResult {
  /** Can't be assigned at all. */
  blocks: Conflict[];
  /** Can be assigned after the person confirms ("Assign anyway"). */
  warnings: Conflict[];
  /** Directly before or after another of the guard's shifts (a double shift, §12.2). */
  isSecondShift: boolean;
  /** The company policy says a supervisor must approve this second shift. */
  needsApproval: boolean;
}

const H = 3_600_000;
const overlapMs = (a: TimeRange, b: TimeRange) =>
  Math.max(
    0,
    Math.min(a.endAt.getTime(), b.endAt.getTime()) -
      Math.max(a.startAt.getTime(), b.startAt.getTime()),
  );

/**
 * Checks giving `candidate` to a guard who already has `existing` shifts (cancelled ones excluded by
 * the caller). Rules come from Settings → Shift rules.
 */
export function checkConflicts(
  candidate: TimeRange,
  existing: readonly TimeRange[],
  rules: Pick<z.infer<typeof ShiftRules>, "doubleShiftPolicy" | "maxHoursPerDay" | "minRestHours">,
): ConflictResult {
  const blocks: Conflict[] = [];
  const warnings: Conflict[] = [];
  const cs = candidate.startAt.getTime();
  const ce = candidate.endAt.getTime();

  if (existing.some((e) => overlapMs(e, candidate) > 0)) {
    blocks.push({ code: "OVERLAP", message: "This guard already works at this time" });
  }

  const adjacent = existing.some((e) => e.endAt.getTime() === cs || e.startAt.getTime() === ce);
  let needsApproval = false;
  if (adjacent) {
    if (rules.doubleShiftPolicy === "not_allowed") {
      blocks.push({
        code: "SECOND_SHIFT_NOT_ALLOWED",
        message: "Your company does not allow second shifts",
      });
    } else if (rules.doubleShiftPolicy === "needs_approval") {
      needsApproval = true;
      warnings.push({
        code: "SECOND_SHIFT_NEEDS_APPROVAL",
        message: "This is a second shift. A supervisor must approve it",
      });
    }
  }

  // Rest: the gap to the nearest shift before/after that is not back-to-back.
  const minRestMs = rules.minRestHours * H;
  let shortestGap = Infinity;
  for (const e of existing) {
    const gapBefore = cs - e.endAt.getTime();
    const gapAfter = e.startAt.getTime() - ce;
    for (const gap of [gapBefore, gapAfter]) {
      if (gap > 0 && gap < shortestGap) shortestGap = gap;
    }
  }
  if (minRestMs > 0 && shortestGap < minRestMs) {
    const hours = Math.floor(shortestGap / H);
    warnings.push({
      code: "SHORT_REST",
      message: `Only ${hours} hours of rest between shifts`,
      params: { hours, minHours: rules.minRestHours },
    });
  }

  // Hours: the most worked in any 24-hour window that starts at a shift start.
  const all = [...existing, candidate];
  let maxMs = 0;
  for (const s of all) {
    const w: TimeRange = { startAt: s.startAt, endAt: new Date(s.startAt.getTime() + 24 * H) };
    const total = all.reduce((sum, r) => sum + overlapMs(r, w), 0);
    if (total > maxMs) maxMs = total;
  }
  if (maxMs > rules.maxHoursPerDay * H) {
    const hours = Math.round(maxMs / H);
    warnings.push({
      code: "TOO_MANY_HOURS",
      message: `This makes ${hours} hours in one day (most allowed: ${rules.maxHoursPerDay})`,
      params: { hours, maxHours: rules.maxHoursPerDay },
    });
  }

  return { blocks, warnings, isSecondShift: adjacent, needsApproval };
}
