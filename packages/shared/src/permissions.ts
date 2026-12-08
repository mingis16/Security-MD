/**
 * The permission matrix (spec §6). Defined ONCE here and enforced by the API guards; the admin app uses
 * the same table to hide buttons a person can't use (hiding is a convenience, the API is the gate).
 *
 * Rules worth knowing:
 * - Salary and pay (`pay.*`) are visible only to OWNER, ADMIN and PAYROLL. Supervisors and client viewers
 *   never see pay. A guard sees only their own pay (`self.pay`).
 * - SUPERVISOR and CLIENT_VIEWER are additionally scoped to their sites in queries (Phase 2+).
 */
import { z } from "zod";
import type { PLATFORM_ROLES, Role, TENANT_ROLES } from "./enums";

export const TENANT_PERMISSIONS = [
  "company.read",
  "company.write",
  "users.read",
  "users.invite",
  "users.manage",
  "audit.read",
  "staff.read",
  "staff.write",
  "staff.activation",
  "pay.read",
  "pay.write",
  "pay.export",
  "sites.read",
  "sites.write",
  "schedule.read",
  "schedule.write",
  "live.view",
  "attendance.review",
  /** Change clock-in/out times, add a missed one or cancel one (DECISIONS D-042). Not supervisors. */
  "attendance.correct",
  "alerts.manage",
  "reports.read",
  /** Phase 9: the company's own plan, usage and invoices (Settings → Plan & billing). */
  "billing.read",
  /** Phase 10: download or erase one guard's personal data on request (SPEC §16, D-119). */
  "privacy.manage",
  "self.shifts",
  "self.pay",
  "self.attendance",
  "portal.view",
] as const;
export const TenantPermission = z.enum(TENANT_PERMISSIONS);
export type TenantPermission = z.infer<typeof TenantPermission>;

export const PLATFORM_PERMISSIONS = [
  "platform.tenants.read",
  "platform.tenants.write",
  "platform.audit.read",
  /** Phase 9: plans, invoices, payments (D-098 …). */
  "platform.billing.read",
  "platform.billing.write",
  /** "View as company" for support: time-limited, read-only, reason required, audited. */
  "platform.impersonate",
  "platform.health.read",
] as const;
export type PlatformPermission = (typeof PLATFORM_PERMISSIONS)[number];

export type Permission = TenantPermission | PlatformPermission;
export type TenantRole = (typeof TENANT_ROLES)[number];
export type PlatformRole = (typeof PLATFORM_ROLES)[number];

const ALL_TENANT = [...TENANT_PERMISSIONS].filter(
  (p) => !p.startsWith("self.") && p !== "portal.view",
) as TenantPermission[];

const OPERATIONS: TenantPermission[] = [
  "company.read",
  "users.read",
  "staff.read",
  "staff.write",
  "staff.activation",
  "sites.read",
  "sites.write",
  "schedule.read",
  "schedule.write",
  "live.view",
  "attendance.review",
  "attendance.correct",
  "alerts.manage",
  "reports.read",
];

export const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  SUPER_ADMIN: PLATFORM_PERMISSIONS,
  PLATFORM_SUPPORT: [
    "platform.tenants.read",
    "platform.audit.read",
    "platform.billing.read",
    "platform.impersonate",
    "platform.health.read",
  ],
  OWNER: ALL_TENANT,
  ADMIN: ALL_TENANT,
  OPS_MANAGER: OPERATIONS,
  SUPERVISOR: [
    "company.read",
    "staff.read",
    "sites.read",
    "schedule.read",
    "live.view",
    "attendance.review",
    "alerts.manage",
    "reports.read",
  ],
  PAYROLL: ["company.read", "staff.read", "pay.read", "pay.write", "pay.export", "reports.read"],
  GUARD: ["self.shifts", "self.pay", "self.attendance"],
  CLIENT_VIEWER: ["portal.view"],
};

export function can(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}

/** §16: TOTP MFA is required for owner, admin, payroll and platform roles. */
export const MFA_REQUIRED_ROLES: readonly Role[] = [
  "OWNER",
  "ADMIN",
  "PAYROLL",
  "SUPER_ADMIN",
  "PLATFORM_SUPPORT",
];
export function mfaRequired(role: Role): boolean {
  return MFA_REQUIRED_ROLES.includes(role);
}

/** Roles that sign in to the agency admin web app (guards use the phone app; client viewers the portal). */
export const ADMIN_WEB_ROLES: readonly TenantRole[] = [
  "OWNER",
  "ADMIN",
  "OPS_MANAGER",
  "SUPERVISOR",
  "PAYROLL",
];

/** Roles a web user can be invited as. Guards are added as staff (Phase 2) and get an activation code. */
export const INVITABLE_ROLES = [
  "OWNER",
  "ADMIN",
  "OPS_MANAGER",
  "SUPERVISOR",
  "PAYROLL",
  "CLIENT_VIEWER",
] as const satisfies readonly TenantRole[];
export type InvitableRole = (typeof INVITABLE_ROLES)[number];

/**
 * Who may give which role. Only an OWNER can create or change another OWNER, so an ADMIN can never
 * promote themselves above the people who own the company.
 */
export function canAssignRole(actor: Role, target: Role): boolean {
  if (!can(actor, "users.invite")) return false;
  if (!(INVITABLE_ROLES as readonly Role[]).includes(target)) return false;
  if (target === "OWNER") return actor === "OWNER";
  return true;
}
