/**
 * Request shapes for pay (spec §11; Phase 8): leave, public holidays, adjustments, waivers, payout
 * details and "Ask about my pay". Shared by the API (validation) and the admin / guard apps (forms).
 */
import { z } from "zod";
import { WAIVABLE_RULES } from "./payroll/calculate";

const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-31");
export const PeriodKey = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use a month like 2026-12");

export const LEAVE_KINDS = ["annual", "sick", "family", "unpaid", "other"] as const;
export type LeaveKind = (typeof LEAVE_KINDS)[number];

export const LeaveInput = z
  .object({
    userId: z.uuid(),
    startDate: IsoDate,
    endDate: IsoDate,
    kind: z.enum(LEAVE_KINDS),
    /** Unpaid leave is always unpaid; other kinds default to paid (D-088). */
    paid: z.boolean().optional(),
    reason: z.string().trim().max(500).optional(),
  })
  .refine((l) => l.endDate >= l.startDate, {
    message: "The last day must be on or after the first day",
    path: ["endDate"],
  })
  .transform((l) => ({ ...l, paid: l.kind === "unpaid" ? false : (l.paid ?? true) }));
export type LeaveInput = z.infer<typeof LeaveInput>;

export const HolidayInput = z.object({
  date: IsoDate,
  name: z.string().trim().min(1).max(120),
});
export type HolidayInput = z.infer<typeof HolidayInput>;

/** Adjustments the office can add by hand (corrections are made by the system, D-090). */
export const MANUAL_ADJUSTMENT_KINDS = [
  "advance",
  "loan",
  "uniform",
  "other_deduction",
  "bonus",
  "allowance",
] as const;
export type ManualAdjustmentKind = (typeof MANUAL_ADJUSTMENT_KINDS)[number];
export const adjustmentDirection = (kind: ManualAdjustmentKind): "add" | "deduct" =>
  kind === "bonus" || kind === "allowance" ? "add" : "deduct";

export const AdjustmentInput = z.object({
  userId: z.uuid(),
  kind: z.enum(MANUAL_ADJUSTMENT_KINDS),
  /** Typed amount in major units, e.g. "500" or "1,250.50" (parsed with the company currency). */
  amount: z.string().trim().min(1).max(20),
  instalments: z.number().int().min(1).max(24).default(1),
  startPeriod: PeriodKey,
  description: z.string().trim().min(1).max(300),
});
export type AdjustmentInput = z.infer<typeof AdjustmentInput>;

export const CancelAdjustmentInput = z.object({ reason: z.string().trim().min(3).max(300) });

export const WaiverInput = z.object({
  assignmentId: z.uuid(),
  rule: z.enum(WAIVABLE_RULES),
  reason: z.string().trim().min(3).max(500),
});
export type WaiverInput = z.infer<typeof WaiverInput>;

export const PAYOUT_METHODS = ["mobile_money", "bank", "cash"] as const;
export const PayoutDetailsInput = z.object({
  payoutMethod: z.enum(PAYOUT_METHODS).nullable(),
  payoutProvider: z.string().trim().max(80).nullable(),
  payoutAccount: z.string().trim().max(60).nullable(),
});
export type PayoutDetailsInput = z.infer<typeof PayoutDetailsInput>;

export const PayQuestionInput = z.object({
  period: PeriodKey,
  message: z.string().trim().min(1).max(1000),
});
export type PayQuestionInput = z.infer<typeof PayQuestionInput>;

export const PayAnswerInput = z.object({ answer: z.string().trim().min(1).max(1000) });

export const LockPeriodInput = z.object({
  /** The person ticked "I have checked the totals". */
  confirm: z.literal(true),
});
