/**
 * Drizzle schema — TypeScript view of the tables. The DDL itself (RLS, triggers, grants, partial indexes)
 * lives in hand-written SQL migrations (DECISIONS D-004); keep both in step.
 * Conventions (spec §8): UUID v7 ids generated in the app, created_at/updated_at on every table,
 * tenant_id first in every tenant-table index, money as bigint minor units + char(3) currency.
 */
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  char,
  customType,
  date,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

export const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });
export const inet = customType<{ data: string; driverData: string }>({ dataType: () => "inet" });

const tz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const createdAt = () =>
  tz("created_at")
    .notNull()
    .default(sql`now()`);
const updatedAt = () =>
  tz("updated_at")
    .notNull()
    .default(sql`now()`);

// ── tenancy ──────────────────────────────────────────────────────────────────────────────────────

export const tenants = pgTable("tenants", {
  id: uuid("id").primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
  status: text("status", { enum: ["trial", "active", "past_due", "suspended", "archived"] })
    .notNull()
    .default("trial"),
  statusReason: text("status_reason"),
  planCode: text("plan_code").notNull().default("trial"),
  trialEndsAt: tz("trial_ends_at"),
  country: char("country", { length: 2 }).notNull(),
  timezone: text("timezone").notNull(),
  currency: char("currency", { length: 3 }).notNull(),
  locale: text("locale").notNull().default("en"),
  branding: jsonb("branding")
    .$type<{ primaryColor: string | null; logoKey: string | null }>()
    .notNull(),
  settings: jsonb("settings").$type<Record<string, unknown>>().notNull(),
  onboardingStep: smallint("onboarding_step").notNull().default(0),
  onboardingCompletedAt: tz("onboarding_completed_at"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  deletedAt: tz("deleted_at"),
});

export const users = pgTable("users", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  role: text("role", {
    enum: ["OWNER", "ADMIN", "OPS_MANAGER", "SUPERVISOR", "PAYROLL", "GUARD", "CLIENT_VIEWER"],
  }).notNull(),
  status: text("status", { enum: ["active", "disabled"] })
    .notNull()
    .default("active"),
  fullName: text("full_name").notNull(),
  email: text("email"),
  phone: text("phone"),
  badgeNumber: text("badge_number"),
  passwordHash: text("password_hash"),
  pinHash: text("pin_hash"),
  mfaSecretEnc: text("mfa_secret_enc"),
  mfaEnabledAt: tz("mfa_enabled_at"),
  mfaLastStep: bigint("mfa_last_step", { mode: "number" }),
  failedLogins: smallint("failed_logins").notNull().default(0),
  lockedUntil: tz("locked_until"),
  lastLoginAt: tz("last_login_at"),
  preferredLanguage: text("preferred_language").notNull().default("en"),
  referencePhotoKey: text("reference_photo_key"),
  employmentStart: date("employment_start"),
  employmentEnd: date("employment_end"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  deletedAt: tz("deleted_at"),
});

export const authLookups = pgTable(
  "auth_lookups",
  {
    kind: text("kind", { enum: ["email", "activation"] }).notNull(),
    keyHash: bytea("key_hash").notNull(),
    tenantId: uuid("tenant_id").notNull(),
    userId: uuid("user_id").notNull(),
    expiresAt: tz("expires_at"),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.kind, t.keyHash] })],
);

export const devices = pgTable("devices", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  userId: uuid("user_id").notNull(),
  platform: text("platform", { enum: ["android", "ios"] }).notNull(),
  model: text("model"),
  osVersion: text("os_version"),
  appVersion: text("app_version"),
  publicKey: text("public_key"),
  attestationStatus: text("attestation_status", { enum: ["unchecked", "passed", "failed"] })
    .notNull()
    .default("unchecked"),
  boundAt: tz("bound_at")
    .notNull()
    .default(sql`now()`),
  revokedAt: tz("revoked_at"),
  lastSeenAt: tz("last_seen_at"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const sessions = pgTable("sessions", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  userId: uuid("user_id").notNull(),
  deviceId: uuid("device_id"),
  kind: text("kind", { enum: ["web", "device"] }).notNull(),
  tokenHash: bytea("token_hash").notNull(),
  previousTokenHash: bytea("previous_token_hash"),
  rotatedAt: tz("rotated_at"),
  userAgent: text("user_agent"),
  ip: inet("ip"),
  lastUsedAt: tz("last_used_at")
    .notNull()
    .default(sql`now()`),
  expiresAt: tz("expires_at").notNull(),
  revokedAt: tz("revoked_at"),
  revokedReason: text("revoked_reason"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const invitations = pgTable("invitations", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  email: text("email").notNull(),
  fullName: text("full_name").notNull(),
  role: text("role", {
    enum: ["OWNER", "ADMIN", "OPS_MANAGER", "SUPERVISOR", "PAYROLL", "CLIENT_VIEWER"],
  }).notNull(),
  tokenHash: bytea("token_hash").notNull(),
  invitedBy: uuid("invited_by"),
  invitedByPlatform: boolean("invited_by_platform").notNull().default(false),
  expiresAt: tz("expires_at").notNull(),
  acceptedAt: tz("accepted_at"),
  acceptedUserId: uuid("accepted_user_id"),
  revokedAt: tz("revoked_at"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const auditLogs = pgTable("audit_logs", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  actorType: text("actor_type", { enum: ["user", "platform", "system"] }).notNull(),
  actorId: uuid("actor_id"),
  actorName: text("actor_name"),
  action: text("action").notNull(),
  targetType: text("target_type"),
  targetId: uuid("target_id"),
  requestId: text("request_id"),
  ip: inet("ip"),
  userAgent: text("user_agent"),
  data: jsonb("data").$type<Record<string, unknown>>().notNull(),
  createdAt: createdAt(),
});

// ── platform (no tenant; the app role has no access) ───────────────────────────────────────────────

export const platformUsers = pgTable("platform_users", {
  id: uuid("id").primaryKey(),
  email: text("email").notNull(),
  fullName: text("full_name").notNull(),
  role: text("role", { enum: ["SUPER_ADMIN", "PLATFORM_SUPPORT"] }).notNull(),
  status: text("status", { enum: ["active", "disabled"] })
    .notNull()
    .default("active"),
  passwordHash: text("password_hash").notNull(),
  mfaSecretEnc: text("mfa_secret_enc"),
  mfaEnabledAt: tz("mfa_enabled_at"),
  mfaLastStep: bigint("mfa_last_step", { mode: "number" }),
  failedLogins: smallint("failed_logins").notNull().default(0),
  lockedUntil: tz("locked_until"),
  lastLoginAt: tz("last_login_at"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const platformSessions = pgTable("platform_sessions", {
  id: uuid("id").primaryKey(),
  userId: uuid("user_id").notNull(),
  tokenHash: bytea("token_hash").notNull(),
  previousTokenHash: bytea("previous_token_hash"),
  rotatedAt: tz("rotated_at"),
  userAgent: text("user_agent"),
  ip: inet("ip"),
  lastUsedAt: tz("last_used_at")
    .notNull()
    .default(sql`now()`),
  expiresAt: tz("expires_at").notNull(),
  revokedAt: tz("revoked_at"),
  revokedReason: text("revoked_reason"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const platformAuditLogs = pgTable("platform_audit_logs", {
  id: uuid("id").primaryKey(),
  actorType: text("actor_type", { enum: ["platform", "system"] }).notNull(),
  actorId: uuid("actor_id"),
  actorName: text("actor_name"),
  action: text("action").notNull(),
  targetTenantId: uuid("target_tenant_id"),
  targetType: text("target_type"),
  targetId: uuid("target_id"),
  reason: text("reason"),
  requestId: text("request_id"),
  ip: inet("ip"),
  data: jsonb("data").$type<Record<string, unknown>>().notNull(),
  createdAt: createdAt(),
});

/**
 * Tables that are deliberately NOT tenant-isolated by RLS, with the reason. The isolation test suite
 * fails if any other table lacks RLS — adding a table here needs a written justification.
 */
export const NON_TENANT_TABLES: Record<string, string> = {
  tenants: "Its id IS the tenant; it has its own RLS policy (id = current tenant).",
  auth_lookups: "Sign-in starts before the tenant is known; holds only keyed hashes → ids (D-012).",
  platform_users: "Platform staff, not tenant data; the app role has no access.",
  platform_sessions: "Platform staff sessions; the app role has no access.",
  platform_audit_logs: "Platform actions across tenants; the app role has no access.",
};
