/**
 * Domain enums shared by API, worker, admin and guard app (spec §6, §7, §8).
 * Defined as `as const` tuples so they work as zod enums, TS unions and Postgres enum sources.
 */
import { z } from "zod";

export const PLATFORM_ROLES = ["SUPER_ADMIN", "PLATFORM_SUPPORT"] as const;
export const TENANT_ROLES = [
  "OWNER",
  "ADMIN",
  "OPS_MANAGER",
  "SUPERVISOR",
  "PAYROLL",
  "GUARD",
  "CLIENT_VIEWER",
] as const;
export const ROLES = [...PLATFORM_ROLES, ...TENANT_ROLES] as const;
export const Role = z.enum(ROLES);
export type Role = z.infer<typeof Role>;

export const TENANT_STATUSES = ["trial", "active", "past_due", "suspended", "archived"] as const;
export const TenantStatus = z.enum(TENANT_STATUSES);
export type TenantStatus = z.infer<typeof TenantStatus>;

export const SHIFT_ASSIGNMENT_STATUSES = [
  "scheduled",
  "confirmed",
  "on_duty",
  "completed",
  "late",
  "no_show",
  "replaced",
  "cancelled",
  "on_leave",
] as const;
export const ShiftAssignmentStatus = z.enum(SHIFT_ASSIGNMENT_STATUSES);
export type ShiftAssignmentStatus = z.infer<typeof ShiftAssignmentStatus>;

export const ATTENDANCE_EVENT_TYPES = [
  "CLOCK_IN",
  "CLOCK_OUT",
  "ZONE_EXIT",
  "ZONE_RETURN",
  "CHECKPOINT_SCAN",
  "PRESENCE_CHECK",
  "SOS",
  "WELLNESS_ACK",
  "WELLNESS_MISSED",
  "TRACKING_LOST",
  "TRACKING_RESUMED",
] as const;
export const AttendanceEventType = z.enum(ATTENDANCE_EVENT_TYPES);
export type AttendanceEventType = z.infer<typeof AttendanceEventType>;

export const TIME_SOURCES = ["server", "monotonic_anchor", "gnss", "unverified"] as const;
export const TimeSource = z.enum(TIME_SOURCES);
export type TimeSource = z.infer<typeof TimeSource>;

export const VERIFICATION_DECISIONS = ["accepted", "flagged", "rejected"] as const;
export const VerificationDecision = z.enum(VERIFICATION_DECISIONS);
export type VerificationDecision = z.infer<typeof VerificationDecision>;

export const STRICTNESS_LEVELS = ["standard", "strict", "maximum"] as const;
export const StrictnessLevel = z.enum(STRICTNESS_LEVELS);
export type StrictnessLevel = z.infer<typeof StrictnessLevel>;

export const ALERT_SEVERITIES = ["low", "medium", "high", "critical"] as const;
export const ALERT_STATUSES = ["open", "acknowledged", "resolved"] as const;

export const PATROL_SLOT_STATUSES = ["ON_TIME", "LATE", "MISSED", "UPCOMING"] as const;
export type PatrolSlotStatus = (typeof PATROL_SLOT_STATUSES)[number];

export const DAILY_RATE_METHODS = ["FIXED_DAYS", "CALENDAR_DAYS", "SCHEDULED_SHIFTS"] as const;
export const DailyRateMethod = z.enum(DAILY_RATE_METHODS);
export type DailyRateMethod = z.infer<typeof DailyRateMethod>;

/** UI status kinds — map 1:1 to the fixed status colours in @guardops/ui-tokens (§5.1). */
export const UI_STATUS = ["ok", "warn", "danger", "idle"] as const;
export type UiStatus = (typeof UI_STATUS)[number];
