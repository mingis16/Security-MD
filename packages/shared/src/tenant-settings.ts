/**
 * Company (tenant) settings — the choices made in the onboarding wizard (spec §12.5) and edited later in
 * Settings. Stored in `tenants.settings` (jsonb) and ALWAYS validated by this schema on the way in.
 *
 * Defaults are the "Recommended" values from the spec (§9, §10.1, §11.3). Money is minor units as a
 * digit string (JSON has no bigint) and multipliers are basis points (1.0 = 10000) — never floats.
 */
import { z } from "zod";
import { AlertSettings } from "./alerts";
import { DailyRateMethod, StrictnessLevel } from "./enums";

export const WORK_TYPES = ["static", "mobile_patrol", "event"] as const;
export const WorkType = z.enum(WORK_TYPES);
export type WorkType = z.infer<typeof WorkType>;

const int = (min: number, max: number) => z.number().int().min(min).max(max);
/** Minor units as a non-negative integer string, e.g. "0" or "150000". */
const MinorAmount = z.string().regex(/^\d{1,15}$/, "Use whole minor units");

export const VerificationSettings = z.object({
  /** Extra metres around the site boundary that still count as on site (§9 Standard: 50–150 m). */
  boundaryBufferM: int(0, 300).default(100),
  /** GPS fixes worse than this ask the guard to wait or use QR (§9.1). */
  accuracyThresholdM: int(10, 200).default(50),
  /** Faster than this between two known points ⇒ "impossible travel", flagged (§9.1). */
  maxSpeedKmh: int(50, 1000).default(150),
});

export const DOUBLE_SHIFT_POLICIES = ["allowed", "needs_approval", "not_allowed"] as const;

export const ShiftRules = z.object({
  /** Minutes after shift start before a guard is marked late. */
  lateAfterMinutes: int(0, 60).default(5),
  /** Not clocked in within this many minutes of shift start ⇒ absent (§11.3: default 2 h). */
  absentAfterMinutes: int(30, 1440).default(120),
  /** How long a guard may be outside the boundary before "left site" (§9.7: default 5 min). */
  leaveSiteGraceMinutes: int(1, 60).default(5),
  doubleShiftPolicy: z.enum(DOUBLE_SHIFT_POLICIES).default("needs_approval"),
  /** Maximum hours a guard may work in 24 h (§12.2: e.g. 16). */
  maxHoursPerDay: int(8, 24).default(16),
  /** Minimum rest between shifts, for the "too little rest" warning. */
  minRestHours: int(0, 24).default(8),
});

export const PatrolSettings = z
  .object({
    enabled: z.boolean().default(true),
    intervalMinutes: int(15, 120).default(30),
    earlyWindowMinutes: int(0, 15).default(5),
    graceMinutes: int(0, 30).default(10),
    mode: z.enum(["tick", "checkpoints"]).default("tick"),
    note: z.enum(["optional", "required_on_issue"]).default("optional"),
    alertAfterMissed: int(1, 5).default(2),
    lowMovementCheck: z.boolean().default(false),
    /** Metres: a tick is flagged LOW_MOVEMENT if the guard moved less since the last tick. */
    lowMovementMeters: int(10, 500).default(30),
    /** Photo / voice notes after a patrol (spec §10.3; plan features, off by default). Company-wide. */
    photoNotes: z.boolean().default(false),
    voiceNotes: z.boolean().default(false),
  })
  .refine((p) => p.earlyWindowMinutes + p.graceMinutes < p.intervalMinutes, {
    message: "Early time plus grace must be shorter than the time between patrols",
    path: ["graceMinutes"],
  });

export const LateTier = z.object({ fromMinutes: int(1, 1440), percent: int(1, 100) });

export const PayRules = z.object({
  period: z.literal("monthly").default("monthly"),
  /** Day of the month salaries are paid (29–31 mean "last day" in shorter months). */
  paydayOfMonth: int(1, 31).default(28),
  dailyRateMethod: DailyRateMethod.default("FIXED_DAYS"),
  /** Used by FIXED_DAYS (§11.2: default 30, e.g. 26). */
  fixedDays: int(20, 31).default(30),
  /** Shifts longer than this many hours count as 2 work days (null = off). */
  longShiftDoubleDayHours: int(13, 24).nullable().default(null),
  absence: z
    .object({
      /** Daily wages taken off for each absent day (§11.3: 1). */
      dailyWages: int(0, 3).default(1),
      extraPenaltyMinor: MinorAmount.default("0"),
    })
    .prefault({}),
  late: z
    .object({
      mode: z.enum(["none", "per_minute", "tiered"]).default("per_minute"),
      graceMinutes: int(0, 60).default(5),
      tiers: z
        .array(LateTier)
        .max(5)
        .default([
          { fromMinutes: 15, percent: 25 },
          { fromMinutes: 60, percent: 50 },
        ]),
    })
    .prefault({}),
  leftEarlySameAsLate: z.boolean().default(true),
  missedPatrols: z
    .object({
      mode: z.enum(["off", "fixed", "percent"]).default("off"),
      amountMinor: MinorAmount.default("0"),
      percentOfDailyWage: int(0, 100).default(0),
      freePerMonth: int(0, 100).default(0),
    })
    .prefault({}),
  /** Extra-shift pay multiplier in basis points (10000 = 1.0×). */
  overtimeMultiplierBp: int(10000, 30000).default(10000),
  holidayMultiplierBp: int(10000, 30000).default(10000),
  maxDeductionPercent: int(0, 100).default(100),
  deductionWarningPercent: int(0, 100).default(30),
});

export const AttendanceSettings = z.object({
  /** Clock-in selfies are deleted after this many days (spec §9.4, DECISIONS D-031). */
  selfieRetentionDays: int(7, 730).default(90),
  /** Guards' Help tab falls back to this number when their home site has no supervisor. */
  helpPhone: z
    .string()
    .trim()
    .regex(/^\+?[0-9 ()-]{6,24}$/, "Use a phone number like +232 76 123456")
    .nullable()
    .default(null),
  /** Share of normal clock-ins sent to "Needs checking" at random (§9.4; DECISIONS D-043). */
  reviewSamplePercent: int(0, 100).default(5),
});

/**
 * Live tracking during shifts (spec §9.7, §12.1; Phase 6). Location is only ever recorded between
 * clock-in and clock-out; "left site" uses `shiftRules.leaveSiteGraceMinutes`.
 */
export const TrackingSettings = z.object({
  /** Off ⇒ the app never starts tracking and the server refuses location points. */
  enabled: z.boolean().default(true),
  /** How often the phone sends its saved points (it sends at once when the guard leaves the site). */
  uploadEverySeconds: int(60, 300).default(120),
  /** No points for this long ⇒ "tracking lost" (amber), kept separate from "left site" (red). */
  trackingLostMinutes: int(5, 60).default(10),
  /** The phone warns the guard ("You are outside your site") during the grace time. */
  warnGuardOutside: z.boolean().default(true),
  /** Random "Are you there?" checks with a photo (§9.7, optional; DECISIONS D-066). */
  presenceChecks: z
    .object({
      enabled: z.boolean().default(false),
      perShift: int(1, 6).default(2),
      answerMinutes: int(2, 10).default(3),
    })
    .prefault({}),
});
export type TrackingSettings = z.infer<typeof TrackingSettings>;

/** Columns a payout sheet can have (spec §11.5); the bank / mobile-money file layout comes later. */
export const PAYOUT_COLUMNS = [
  "badge",
  "name",
  "phone",
  "method",
  "provider",
  "account",
  "amount",
  "currency",
  "site",
  "period",
] as const;
export type PayoutColumn = (typeof PAYOUT_COLUMNS)[number];

export const PayoutSheetSettings = z.object({
  columns: z
    .array(z.enum(PAYOUT_COLUMNS))
    .min(1)
    .max(PAYOUT_COLUMNS.length)
    .refine((c) => new Set(c).size === c.length, "Each column once")
    .default(["badge", "name", "phone", "provider", "account", "amount", "currency"]),
  /** Amounts in major units with decimals ("2897.92") or whole minor units ("289792"). */
  amountAs: z.enum(["major", "minor"]).default("major"),
});
export type PayoutSheetSettings = z.infer<typeof PayoutSheetSettings>;

/**
 * Client portal (spec §12.3; Phase 8, D-093). Names and clock-in photos are shown by default — the
 * founder's choice — and the company can switch either off. Guards are told in the photo consent.
 */
export const PortalSettings = z.object({
  showGuardNames: z.boolean().default(true),
  showPhotos: z.boolean().default(true),
  /** A PDF of yesterday, emailed to each client contact in the morning (company time). */
  dailyReport: z
    .object({
      enabled: z.boolean().default(true),
      hour: int(5, 11).default(7),
    })
    .prefault({}),
});
export type PortalSettings = z.infer<typeof PortalSettings>;

export const TenantSettings = z.object({
  version: z.literal(1).default(1),
  workTypes: z.array(WorkType).min(1).max(3).default(["static"]),
  strictness: StrictnessLevel.default("standard"),
  verification: VerificationSettings.prefault({}),
  shiftRules: ShiftRules.prefault({}),
  patrols: PatrolSettings.prefault({}),
  pay: PayRules.prefault({}),
  attendance: AttendanceSettings.prefault({}),
  tracking: TrackingSettings.prefault({}),
  alerts: AlertSettings.prefault({}),
  payout: PayoutSheetSettings.prefault({}),
  portal: PortalSettings.prefault({}),
});
export type TenantSettings = z.infer<typeof TenantSettings>;
export type TenantSettingsInput = z.input<typeof TenantSettings>;

/** The recommended settings for a brand-new company. */
export function defaultTenantSettings(): TenantSettings {
  return TenantSettings.parse({});
}

// ── Company profile (columns on `tenants`, not settings) ─────────────────────────────────────────────

function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function isCurrency(code: string): boolean {
  if (!/^[A-Z]{3}$/.test(code)) return false;
  try {
    new Intl.NumberFormat("en", { style: "currency", currency: code });
    return true;
  } catch {
    return false;
  }
}

export const HexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, "Use a colour like #1D4ED8");

export const CompanyProfile = z.object({
  name: z.string().trim().min(2).max(120),
  country: z.string().regex(/^[A-Z]{2}$/, "Pick a country"),
  timezone: z.string().refine(isTimeZone, "Pick a time zone"),
  currency: z.string().refine(isCurrency, "Pick a currency"),
  /** BCP 47 locale for number/date formatting, e.g. "en-SL". */
  locale: z
    .string()
    .regex(/^[a-z]{2,3}(-[A-Z]{2})?$/)
    .default("en"),
  branding: z
    .object({
      primaryColor: HexColor.nullable().default(null),
      /** STUB until logo upload (object storage) lands in Phase 2. */
      logoKey: z.string().nullable().default(null),
    })
    .prefault({}),
});
export type CompanyProfile = z.infer<typeof CompanyProfile>;

/**
 * Launch-market countries first (spec §3: Sierra Leone and West Africa), then a few common others.
 * Choosing a country pre-fills its time zone and currency; both stay editable.
 */
export const COUNTRY_PRESETS = [
  {
    code: "SL",
    name: "Sierra Leone",
    timezone: "Africa/Freetown",
    currency: "SLE",
    locale: "en-SL",
  },
  { code: "LR", name: "Liberia", timezone: "Africa/Monrovia", currency: "LRD", locale: "en-LR" },
  { code: "GN", name: "Guinea", timezone: "Africa/Conakry", currency: "GNF", locale: "fr-GN" },
  { code: "GH", name: "Ghana", timezone: "Africa/Accra", currency: "GHS", locale: "en-GH" },
  { code: "NG", name: "Nigeria", timezone: "Africa/Lagos", currency: "NGN", locale: "en-NG" },
  { code: "GM", name: "The Gambia", timezone: "Africa/Banjul", currency: "GMD", locale: "en-GM" },
  { code: "SN", name: "Senegal", timezone: "Africa/Dakar", currency: "XOF", locale: "fr-SN" },
  {
    code: "CI",
    name: "Côte d'Ivoire",
    timezone: "Africa/Abidjan",
    currency: "XOF",
    locale: "fr-CI",
  },
  { code: "KE", name: "Kenya", timezone: "Africa/Nairobi", currency: "KES", locale: "en-KE" },
  {
    code: "ZA",
    name: "South Africa",
    timezone: "Africa/Johannesburg",
    currency: "ZAR",
    locale: "en-ZA",
  },
  {
    code: "GB",
    name: "United Kingdom",
    timezone: "Europe/London",
    currency: "GBP",
    locale: "en-GB",
  },
  {
    code: "US",
    name: "United States",
    timezone: "America/New_York",
    currency: "USD",
    locale: "en-US",
  },
] as const;

// ── Onboarding wizard (spec §12.5): one schema per step ─────────────────────────────────────────────

export const ONBOARDING_STEPS = [
  "company",
  "workType",
  "strictness",
  "rules",
  "pay",
  "done",
] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

export const WizardCompany = CompanyProfile;
export const WizardWorkType = z.object({ workTypes: z.array(WorkType).min(1).max(3) });
export const WizardStrictness = z.object({ strictness: StrictnessLevel });
export const WizardRules = z.object({
  shiftRules: ShiftRules,
  // 20 min floor: the default early window (5) + grace (10) must stay shorter than the interval.
  // Finer control (down to 15 min) is in Settings → Patrols, where early/grace are editable too.
  patrols: z.object({ enabled: z.boolean(), intervalMinutes: int(20, 120) }),
});
export const WizardPay = z.object({ pay: PayRules });

export const WIZARD_STEP_SCHEMAS = {
  company: WizardCompany,
  workType: WizardWorkType,
  strictness: WizardStrictness,
  rules: WizardRules,
  pay: WizardPay,
  done: z.object({}),
} as const satisfies Record<OnboardingStep, z.ZodType>;
