/**
 * The SaaS business layer (spec §12.4, Phase 9, DECISIONS D-098 …): plans with feature switches and
 * limits, the invoice maths (average active guards per day × price per guard per month) and the
 * late-payment steps. Pure and shared, so the API, the worker and the console agree.
 *
 * Money is bigint minor units, never floats (spec §17).
 */
import { z } from "zod";
import { divRoundHalfUp } from "./money";

// ── plans ──────────────────────────────────────────────────────────────────────────────────────────

/** Switches a plan turns on or off. `faceMatch` is reserved: automatic face matching is not built. */
export const PLAN_FEATURES = [
  "clientPortal",
  "whatsapp",
  "sms",
  "patrolPhotoNotes",
  "patrolVoiceNotes",
  "faceMatch",
] as const;
export type PlanFeature = (typeof PLAN_FEATURES)[number];

export const PlanFeatures = z.object({
  clientPortal: z.boolean(),
  whatsapp: z.boolean(),
  sms: z.boolean(),
  patrolPhotoNotes: z.boolean(),
  patrolVoiceNotes: z.boolean(),
  faceMatch: z.boolean(),
});
export type PlanFeatures = z.infer<typeof PlanFeatures>;

export const PlanLimits = z.object({
  /** Guard accounts (not switched off). null = no limit. */
  maxGuards: z.number().int().min(1).max(1_000_000).nullable(),
  /** WhatsApp + SMS a month (Phase 7 allowance; SOS always sends). */
  messageQuotaMonthly: z.number().int().min(0).max(1_000_000),
  /** The longest the company may keep clock-in photos (Settings → Clock-ins). */
  photoRetentionDaysMax: z.number().int().min(7).max(730),
});
export type PlanLimits = z.infer<typeof PlanLimits>;

const Currency = z.string().regex(/^[A-Z]{3}$/, "Use a 3-letter currency code like SLE");
const MinorDigits = z.string().regex(/^\d{1,15}$/, "Whole minor units, e.g. 5000 for 50.00");

/** Price per active guard per month, one per currency (founder choice: invoices in the company's money). */
export const PlanPrices = z.record(Currency, MinorDigits);
export type PlanPrices = z.infer<typeof PlanPrices>;

export const PlanCode = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{1,31}$/, "Lower-case letters, numbers, - or _ (e.g. standard)");

export const PlanInput = z.object({
  code: PlanCode,
  name: z.string().trim().min(2).max(60),
  description: z.string().trim().max(300).default(""),
  /** A trial plan is never invoiced; when the trial ends the company must move to a paid plan. */
  isTrial: z.boolean().default(false),
  prices: PlanPrices.default({}),
  features: PlanFeatures,
  limits: PlanLimits,
});
export type PlanInput = z.infer<typeof PlanInput>;

/** Per-company exceptions set in the console (e.g. a bigger guard limit for one customer). */
export const PlanOverrides = z.object({
  features: PlanFeatures.partial().default({}),
  limits: PlanLimits.partial().default({}),
});
export type PlanOverrides = z.infer<typeof PlanOverrides>;

export interface EffectivePlan {
  code: string;
  name: string;
  isTrial: boolean;
  features: PlanFeatures;
  limits: PlanLimits;
}

/** The plan as it applies to one company: plan values with that company's overrides on top. */
export function effectivePlan(
  plan: {
    code: string;
    name: string;
    isTrial: boolean;
    features: PlanFeatures;
    limits: PlanLimits;
  },
  overrides?: Partial<PlanOverrides> | null,
): EffectivePlan {
  const o = PlanOverrides.parse(overrides ?? {});
  return {
    code: plan.code,
    name: plan.name,
    isTrial: plan.isTrial,
    features: { ...plan.features, ...stripUndefined(o.features) },
    limits: { ...plan.limits, ...stripUndefined(o.limits) },
  };
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** Plain words for a refused action (shown as-is by the apps). */
export const PLAN_FEATURE_WORDS: Record<PlanFeature, string> = {
  clientPortal: "The client portal is not included in your plan",
  whatsapp: "WhatsApp messages are not included in your plan",
  sms: "SMS messages are not included in your plan",
  patrolPhotoNotes: "Patrol photos are not included in your plan",
  patrolVoiceNotes: "Patrol voice notes are not included in your plan",
  faceMatch: "Face matching is not included in your plan",
};

// ── billing terms and invoices ────────────────────────────────────────────────────────────────────

/** Per company (founder choice): due N days after issue, paused G days after that. Default 14 + 7. */
export const BillingTerms = z.object({
  invoiceDueDays: z.number().int().min(1).max(120),
  graceDays: z.number().int().min(0).max(120),
});
export type BillingTerms = z.infer<typeof BillingTerms>;
export const DEFAULT_BILLING_TERMS: BillingTerms = { invoiceDueDays: 14, graceDays: 7 };

export const PAYMENT_METHODS = ["bank", "mobile_money", "cash", "other"] as const;

export const RecordPaymentInput = z.object({
  /** Decimal text in the invoice currency, e.g. "2500.00". */
  amount: z
    .string()
    .trim()
    .regex(/^\d{1,13}(\.\d{1,3})?$/, "Type an amount like 2500.00"),
  method: z.enum(PAYMENT_METHODS),
  reference: z.string().trim().min(2).max(120),
  paidOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-31"),
  note: z.string().trim().max(500).optional(),
});
export type RecordPaymentInput = z.infer<typeof RecordPaymentInput>;

export const InvoiceLineInput = z.object({
  description: z.string().trim().min(2).max(200),
  /** Signed decimal text: "-500.00" for a discount. */
  amount: z
    .string()
    .trim()
    .regex(/^-?\d{1,13}(\.\d{1,3})?$/, "Type an amount like 500.00 or -500.00"),
});
export type InvoiceLineInput = z.infer<typeof InvoiceLineInput>;

export const VoidInvoiceInput = z.object({ reason: z.string().trim().min(3).max(500) });

export interface InvoiceLine {
  kind: "guards" | "manual";
  description: string;
  /** For "guards": average active guards per day × 100 (two decimals, exact). */
  quantityHundredths: number | null;
  unitMinor: string | null;
  amountMinor: string;
}

/**
 * The guards line of a monthly invoice (founder choice: the average per day). `activeGuardDays` is the
 * sum of the daily snapshots on days the company was billable (trial days and missing days count 0).
 * amount = price × guard-days ÷ days in month, rounded half-up once.
 */
export function guardsCharge(
  pricePerGuardMinor: bigint,
  activeGuardDays: number,
  days: number,
): { averageHundredths: number; amountMinor: bigint } {
  if (days <= 0) throw new Error("days must be positive");
  const sum = BigInt(Math.max(0, Math.trunc(activeGuardDays)));
  const d = BigInt(days);
  return {
    averageHundredths: Number(divRoundHalfUp(sum * 100n, d)),
    amountMinor: divRoundHalfUp(pricePerGuardMinor * sum, d),
  };
}

/** "41.27" from 4127. */
export function hundredthsText(h: number): string {
  const whole = Math.trunc(h / 100);
  return `${whole}.${String(Math.abs(h % 100)).padStart(2, "0")}`;
}

// ── late payment ───────────────────────────────────────────────────────────────────────────────────

export type TenantBillingStatus = "trial" | "active" | "past_due" | "suspended" | "archived";
export type SuspendedFor = "manual" | "nonpayment" | null;

export interface DunningInput {
  status: TenantBillingStatus;
  suspendedFor: SuspendedFor;
  isTrialPlan: boolean;
  trialEndsAt: Date | null;
  /** Due date of the oldest issued invoice that is not fully paid, if any. */
  oldestUnpaidDueAt: Date | null;
  graceDays: number;
  now: Date;
}

export interface DunningChange {
  to: "trial" | "active" | "past_due" | "suspended";
  suspendedFor: SuspendedFor;
  reason: "invoice_overdue" | "trial_ended" | "unpaid_after_grace" | "paid" | "converted";
}

const DAY = 86_400_000;

/**
 * What the company's status should become (spec §12.4 "past_due → grace period → suspended").
 * Only automatic states move: a pause made by hand and archived companies are never touched.
 * - An issued invoice unpaid after its due date, or a trial that ended on the trial plan → past due.
 * - Still so `graceDays` after that date → paused for non-payment (office read-only, guards keep
 *   working — founder choice, D-101).
 * - Paid up (and not on an ended trial) → back to active (or trial while the trial lasts).
 */
export function dunningAction(i: DunningInput): DunningChange | null {
  if (i.status === "archived") return null;
  if (i.status === "suspended" && i.suspendedFor !== "nonpayment") return null;

  const trialOver = i.isTrialPlan && i.trialEndsAt !== null && i.trialEndsAt <= i.now;
  const overdueSince =
    i.oldestUnpaidDueAt && i.oldestUnpaidDueAt <= i.now ? i.oldestUnpaidDueAt : null;
  // The earliest reason the company owes something.
  const since =
    [overdueSince, trialOver ? i.trialEndsAt : null]
      .filter((d): d is Date => d !== null)
      .sort((a, b) => a.getTime() - b.getTime())[0] ?? null;

  if (since) {
    const reason = overdueSince && since === overdueSince ? "invoice_overdue" : "trial_ended";
    const pauseAt = new Date(since.getTime() + i.graceDays * DAY);
    if (i.now >= pauseAt) {
      return i.status === "suspended"
        ? null
        : { to: "suspended", suspendedFor: "nonpayment", reason: "unpaid_after_grace" };
    }
    return i.status === "past_due" ? null : { to: "past_due", suspendedFor: null, reason };
  }

  // Nothing owed.
  const healthy = i.isTrialPlan ? "trial" : "active";
  if (i.status === "past_due" || i.status === "suspended")
    return { to: healthy, suspendedFor: null, reason: "paid" };
  if (i.status === "trial" && !i.isTrialPlan)
    return { to: "active", suspendedFor: null, reason: "converted" };
  return null;
}

/** When a past-due company will be paused, for the banner. */
export function pauseDate(since: Date, graceDays: number): Date {
  return new Date(since.getTime() + graceDays * DAY);
}

// ── shapes the apps read ──────────────────────────────────────────────────────────────────────────

/** In `/v1/auth/me` → `company.billing`: what the banners need. */
export interface CompanyBillingState {
  status: TenantBillingStatus;
  suspendedFor: SuspendedFor;
  plan: EffectivePlan;
  trialEndsAt: string | null;
  /** Set while something is owed: when it became due and when the company will be paused. */
  owed: { reason: "invoice_overdue" | "trial_ended"; since: string; pauseOn: string } | null;
}

/** In `/v1/auth/me` while a support person views the company (read-only). */
export interface ImpersonationInfo {
  sessionId: string;
  byName: string;
  reason: string;
  expiresAt: string;
}

export const ImpersonateInput = z.object({
  reason: z.string().trim().min(10, "Say why (at least 10 letters)").max(500),
  minutes: z.number().int().min(5).max(60).default(30),
});
export type ImpersonateInput = z.infer<typeof ImpersonateInput>;

// ── console requests (platform) ────────────────────────────────────────────────────────────────────

const Reason = z.string().trim().min(3).max(500);

export const SetPlanRequest = z.object({
  planCode: PlanCode,
  reason: Reason,
  /** Only for a trial plan: when the trial ends (ISO). Omit to keep the current date. */
  trialEndsAt: z.iso.datetime().nullable().optional(),
});
export type SetPlanRequest = z.infer<typeof SetPlanRequest>;

export const SetOverridesRequest = z.object({ overrides: PlanOverrides, reason: Reason });
export type SetOverridesRequest = z.infer<typeof SetOverridesRequest>;

export const SetTermsRequest = BillingTerms.extend({ reason: Reason });
export type SetTermsRequest = z.infer<typeof SetTermsRequest>;

export const GenerateInvoiceRequest = z.object({
  year: z.number().int().min(2024).max(2200),
  month: z.number().int().min(1).max(12),
});

export const SetInvoiceLinesRequest = z.object({ lines: z.array(InvoiceLineInput).max(20) });

export const PlatformBillingSettingsInput = z.object({
  fromName: z.string().trim().min(2).max(120),
  fromAddress: z.string().trim().max(500).default(""),
  paymentInstructions: z.string().trim().max(2000).default(""),
  invoiceFooter: z.string().trim().max(500).default(""),
});
export type PlatformBillingSettingsInput = z.infer<typeof PlatformBillingSettingsInput>;

/** Plain words for refused invoice actions (API → console). */
export const INVOICE_PROBLEM_WORDS: Record<string, string> = {
  not_found: "Invoice not found",
  not_draft: "Only a draft can be changed or issued",
  not_issued: "Only an issued, unpaid invoice can take a payment or be cancelled",
  has_problem: "Fix the problem first (e.g. add a price in this currency to the plan)",
  negative_total: "The total cannot be below zero",
  more_than_owed: "The amount is more than what is still owed",
  has_payments: "This invoice has payments, so it cannot be cancelled",
  nothing_to_invoice: "Nothing to invoice for that month (no billable days)",
  already_issued: "That month is already invoiced",
  no_price: "The plan has no price in this company's currency",
};
