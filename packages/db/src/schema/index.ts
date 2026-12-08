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
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  smallint,
  text,
  time,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

export const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });
export const inet = customType<{ data: string; driverData: string }>({ dataType: () => "inet" });
/**
 * PostGIS columns. Read them with `ST_AsGeoJSON(col)` and write with `ST_GeomFromGeoJSON(...)` in raw
 * SQL (see the sites service); selecting the column directly returns hex WKB.
 */
export const geometry = (name: string, kind: "Polygon" | "Point") =>
  customType<{ data: string; driverData: string }>({
    dataType: () => `geometry(${kind}, 4326)`,
  })(name);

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
  /** WhatsApp + SMS messages a month (Phase 7, D-079). */
  messageQuotaMonthly: integer("message_quota_monthly").notNull().default(1000),
  /** Phase 9: per-company exceptions to the plan, billing terms, why a pause happened (D-098 …). */
  planOverrides: jsonb("plan_overrides")
    .$type<{ features?: Record<string, boolean>; limits?: Record<string, number | null> }>()
    .notNull()
    .default({ features: {}, limits: {} }),
  invoiceDueDays: smallint("invoice_due_days").notNull().default(14),
  graceDays: smallint("grace_days").notNull().default(7),
  suspendedFor: text("suspended_for", { enum: ["manual", "nonpayment"] }),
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
  pendingReferencePhotoKey: text("pending_reference_photo_key"),
  referencePhotoStatus: text("reference_photo_status", {
    enum: ["none", "pending", "approved", "rejected"],
  })
    .notNull()
    .default("none"),
  referencePhotoUpdatedAt: tz("reference_photo_updated_at"),
  employmentStart: date("employment_start"),
  employmentEnd: date("employment_end"),
  homeSiteId: uuid("home_site_id"),
  photoConsentAt: tz("photo_consent_at"),
  photoConsentVersion: smallint("photo_consent_version"),
  trackingConsentAt: tz("tracking_consent_at"),
  trackingConsentVersion: smallint("tracking_consent_version"),
  /** Phase 7: the order to try for alerts, and the recorded "yes" to WhatsApp messages. */
  notifyChannels: text("notify_channels")
    .array()
    .$type<("whatsapp" | "sms" | "email")[]>()
    .notNull()
    .default(sql`'{whatsapp,sms,email}'`),
  whatsappOptInAt: tz("whatsapp_opt_in_at"),
  /** Phase 8: payout sheet details. */
  payoutMethod: text("payout_method", { enum: ["mobile_money", "bank", "cash"] }),
  payoutProvider: text("payout_provider"),
  payoutAccount: text("payout_account"),
  /** Phase 8: CLIENT_VIEWER → the client whose sites they see. */
  clientId: uuid("client_id"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  deletedAt: tz("deleted_at"),
  /** Personal data erased on request (Phase 10, D-119): the row stays for pay and attendance records. */
  erasedAt: tz("erased_at"),
  /** Client contacts: when the morning report email was stopped (D-121). Null = sent. */
  dailyReportOffAt: tz("daily_report_off_at"),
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
  attestationCheckedAt: tz("attestation_checked_at"),
  attestationDetail: jsonb("attestation_detail").$type<Record<string, unknown>>(),
  integrityNonceHash: text("integrity_nonce_hash"),
  integrityNonceExpiresAt: tz("integrity_nonce_expires_at"),
  boundAt: tz("bound_at")
    .notNull()
    .default(sql`now()`),
  revokedAt: tz("revoked_at"),
  lastSeenAt: tz("last_seen_at"),
  /** Expo push token of the guard app (Phase 7). */
  pushToken: text("push_token"),
  pushTokenAt: tz("push_token_at"),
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
  /** Phase 8: client contact invitations. */
  clientId: uuid("client_id"),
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

// ── Phase 2: sites, staff pay, scheduling, imports ────────────────────────────────────────────────

export const clients = pgTable("clients", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  name: text("name").notNull(),
  contactName: text("contact_name"),
  contactPhone: text("contact_phone"),
  contactEmail: text("contact_email"),
  notes: text("notes"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  deletedAt: tz("deleted_at"),
});

export const sites = pgTable("sites", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  clientId: uuid("client_id"),
  name: text("name").notNull(),
  address: text("address"),
  timezone: text("timezone").notNull(),
  geofence: geometry("geofence", "Polygon").notNull(),
  center: geometry("center", "Point").notNull(),
  radiusM: integer("radius_m"),
  indoor: boolean("indoor").notNull().default(false),
  accuracyThresholdM: smallint("accuracy_threshold_m"),
  patrolOverrides: jsonb("patrol_overrides").$type<Record<string, unknown> | null>(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  deletedAt: tz("deleted_at"),
});

export const posts = pgTable("posts", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  siteId: uuid("site_id").notNull(),
  name: text("name").notNull(),
  instructions: text("instructions"),
  patrolOverrides: jsonb("patrol_overrides").$type<Record<string, unknown> | null>(),
  sortOrder: smallint("sort_order").notNull().default(0),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  deletedAt: tz("deleted_at"),
});

export const checkpoints = pgTable("checkpoints", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  postId: uuid("post_id").notNull(),
  label: text("label").notNull(),
  tagUid: text("tag_uid").notNull(),
  location: geometry("location", "Point"),
  routeOrder: smallint("route_order").notNull().default(0),
  secretEnc: text("secret_enc").notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  deletedAt: tz("deleted_at"),
});

export const userSiteScopes = pgTable("user_site_scopes", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  userId: uuid("user_id").notNull(),
  siteId: uuid("site_id").notNull(),
  createdBy: uuid("created_by"),
  createdAt: createdAt(),
});

export interface AllowanceRow {
  kind: "transport" | "food" | "risk" | "other";
  label?: string;
  /** Minor units as a digit string (JSON has no bigint). */
  amountMinor: string;
}

export const staffCompensation = pgTable("staff_compensation", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  userId: uuid("user_id").notNull(),
  effectiveFrom: date("effective_from").notNull(),
  amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
  currency: char("currency", { length: 3 }).notNull(),
  allowances: jsonb("allowances").$type<AllowanceRow[]>().notNull(),
  reason: text("reason"),
  source: text("source", { enum: ["manual", "import"] })
    .notNull()
    .default("manual"),
  createdBy: uuid("created_by"),
  createdAt: createdAt(),
});

export const rosterTemplates = pgTable("roster_templates", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  siteId: uuid("site_id").notNull(),
  postId: uuid("post_id"),
  name: text("name").notNull(),
  /** "HH:MM:SS" from Postgres. */
  startTime: time("start_time").notNull(),
  durationMinutes: smallint("duration_minutes").notNull(),
  requiredGuards: smallint("required_guards").notNull().default(1),
  rule: jsonb("rule").$type<Record<string, unknown>>().notNull(),
  activeFrom: date("active_from").notNull(),
  activeUntil: date("active_until"),
  guardIds: uuid("guard_ids").array().notNull(),
  generatedUntil: date("generated_until"),
  createdBy: uuid("created_by"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  deletedAt: tz("deleted_at"),
});

export const shifts = pgTable("shifts", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  siteId: uuid("site_id").notNull(),
  postId: uuid("post_id"),
  templateId: uuid("template_id"),
  startAt: tz("start_at").notNull(),
  endAt: tz("end_at").notNull(),
  requiredGuards: smallint("required_guards").notNull().default(1),
  status: text("status", { enum: ["scheduled", "cancelled"] })
    .notNull()
    .default("scheduled"),
  cancelReason: text("cancel_reason"),
  isOpen: boolean("is_open").notNull().default(false),
  notes: text("notes"),
  createdBy: uuid("created_by"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const shiftAssignments = pgTable("shift_assignments", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  shiftId: uuid("shift_id").notNull(),
  guardId: uuid("guard_id").notNull(),
  startAt: tz("start_at").notNull(),
  endAt: tz("end_at").notNull(),
  status: text("status", {
    enum: [
      "scheduled",
      "confirmed",
      "on_duty",
      "completed",
      "late",
      "no_show",
      "replaced",
      "cancelled",
      "on_leave",
    ],
  })
    .notNull()
    .default("scheduled"),
  source: text("source", { enum: ["manual", "template", "open_shift"] })
    .notNull()
    .default("manual"),
  isSecondary: boolean("is_secondary").notNull().default(false),
  isOvertime: boolean("is_overtime").notNull().default(false),
  needsApproval: boolean("needs_approval").notNull().default(false),
  approvedBy: uuid("approved_by"),
  approvedAt: tz("approved_at"),
  replacedBy: uuid("replaced_by"),
  lateMinutes: integer("late_minutes"),
  earlyLeaveMinutes: integer("early_leave_minutes"),
  finalOutcome: text("final_outcome"),
  createdBy: uuid("created_by"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

// ── attendance (Phase 3) ─────────────────────────────────────────────────────────────────────────

export const attendanceEvents = pgTable("attendance_events", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  guardId: uuid("guard_id").notNull(),
  deviceId: uuid("device_id").notNull(),
  assignmentId: uuid("assignment_id"),
  shiftId: uuid("shift_id"),
  siteId: uuid("site_id"),
  type: text("type", {
    enum: [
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
    ],
  }).notNull(),
  clientTime: tz("client_time"),
  serverReceivedAt: tz("server_received_at")
    .notNull()
    .default(sql`now()`),
  trustedTime: tz("trusted_time").notNull(),
  timeSource: text("time_source", {
    enum: ["server", "monotonic_anchor", "gnss", "unverified"],
  }).notNull(),
  bootId: text("boot_id"),
  elapsedMs: bigint("elapsed_ms", { mode: "number" }),
  location: geometry("location", "Point"),
  accuracyM: real("accuracy_m"),
  fixTime: tz("fix_time"),
  distanceM: real("distance_m"),
  isMock: boolean("is_mock").notNull().default(false),
  integrityVerdict: text("integrity_verdict", { enum: ["unchecked", "passed", "failed"] })
    .notNull()
    .default("unchecked"),
  signatureValid: boolean("signature_valid").notNull(),
  wasOffline: boolean("was_offline").notNull().default(false),
  selfieKey: text("selfie_key"),
  selfieSha256: text("selfie_sha256"),
  livenessChallenge: text("liveness_challenge"),
  livenessResult: text("liveness_result", {
    enum: ["passed", "failed", "not_required", "missing"],
  }),
  faceMatchScore: real("face_match_score"),
  verificationScore: smallint("verification_score").notNull(),
  verificationReasons: jsonb("verification_reasons").$type<string[]>().notNull(),
  decision: text("decision", { enum: ["accepted", "flagged", "rejected"] }).notNull(),
  appVersion: text("app_version"),
  payload: text("payload").notNull(),
  signature: text("signature").notNull(),
  sampled: boolean("sampled").notNull().default(false),
  qrCheckpointId: uuid("qr_checkpoint_id"),
  qrResult: text("qr_result", { enum: ["valid", "invalid", "wrong_site"] }),
  createdAt: createdAt(),
});

/** Append-only: a person approves/rejects a flagged event; the latest row wins (spec §9.8). */
export const attendanceReviews = pgTable("attendance_reviews", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  eventId: uuid("event_id").notNull(),
  reviewerId: uuid("reviewer_id").notNull(),
  outcome: text("outcome", { enum: ["approved", "rejected"] }).notNull(),
  note: text("note"),
  createdAt: createdAt(),
});

/** Append-only: a manager sets or clears a clock-in/out time, always with a reason (spec §9.8). */
export const attendanceOverrides = pgTable("attendance_overrides", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  assignmentId: uuid("assignment_id").notNull(),
  guardId: uuid("guard_id").notNull(),
  kind: text("kind", { enum: ["set_in", "set_out", "clear_in", "clear_out"] }).notNull(),
  correctedTime: tz("corrected_time"),
  reason: text("reason").notNull(),
  createdBy: uuid("created_by").notNull(),
  createdAt: createdAt(),
});

export const deviceTimeAnchors = pgTable("device_time_anchors", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  deviceId: uuid("device_id").notNull(),
  bootId: text("boot_id").notNull(),
  elapsedMs: bigint("elapsed_ms", { mode: "number" }).notNull(),
  serverTime: tz("server_time").notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const jobCursors = pgTable("job_cursors", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  name: text("name").notNull(),
  position: tz("position").notNull(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const importJobs = pgTable("import_jobs", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  kind: text("kind", { enum: ["staff"] })
    .notNull()
    .default("staff"),
  status: text("status", {
    enum: ["previewed", "queued", "running", "done", "failed", "cancelled"],
  })
    .notNull()
    .default("previewed"),
  fileName: text("file_name").notNull(),
  fileKey: text("file_key"),
  totalRows: integer("total_rows").notNull().default(0),
  validRows: integer("valid_rows").notNull().default(0),
  rows: jsonb("rows").$type<unknown[]>().notNull(),
  errors: jsonb("errors").$type<{ row: number; column: string; message: string }[]>().notNull(),
  summary: jsonb("summary").$type<Record<string, unknown>>().notNull(),
  processed: integer("processed").notNull().default(0),
  createdCount: integer("created_count").notNull().default(0),
  updatedCount: integer("updated_count").notNull().default(0),
  failedCount: integer("failed_count").notNull().default(0),
  createdBy: uuid("created_by"),
  startedAt: tz("started_at"),
  finishedAt: tz("finished_at"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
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
  plans: "Platform-wide price list; companies may read it, only the platform changes it (D-098).",
  platform_settings: "The platform's own billing details; the app role has no access.",
};

// ── Phase 5: patrols (spec §10) ─────────────────────────────────────────────────────────────────
/** Postgres bit(128) as a '0'/'1' string (bit k−1 = slot k). */
export const bits128 = customType<{ data: string; driverData: string }>({
  dataType: () => "bit(128)",
});

/** One row per shift assignment: settings copied at clock-in, counts and slot bitmaps (spec §10.5). */
export const patrolStatus = pgTable("patrol_status", {
  assignmentId: uuid("assignment_id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  guardId: uuid("guard_id").notNull(),
  siteId: uuid("site_id").notNull(),
  postId: uuid("post_id"),
  startAt: tz("start_at").notNull(),
  endAt: tz("end_at").notNull(),
  intervalMin: smallint("interval_min").notNull(),
  earlyMin: smallint("early_min").notNull(),
  graceMin: smallint("grace_min").notNull(),
  mode: text("mode", { enum: ["tick", "checkpoints"] }).notNull(),
  noteRule: text("note_rule", { enum: ["optional", "required_on_issue"] }).notNull(),
  alertAfter: smallint("alert_after").notNull(),
  lowMovementM: smallint("low_movement_m"),
  photoNotes: boolean("photo_notes").notNull().default(false),
  voiceNotes: boolean("voice_notes").notNull().default(false),
  slotCount: smallint("slot_count").notNull(),
  firstSlot: smallint("first_slot").notNull().default(1),
  lastSlot: smallint("last_slot").notNull().default(0),
  expectedCount: smallint("expected_count").notNull().default(0),
  completedCount: smallint("completed_count").notNull().default(0),
  onTimeCount: smallint("on_time_count").notNull().default(0),
  lateCount: smallint("late_count").notNull().default(0),
  missedCount: smallint("missed_count").notNull().default(0),
  completedSlots: bits128("completed_slots").notNull(),
  lateSlots: bits128("late_slots").notNull(),
  missedSlots: bits128("missed_slots").notNull(),
  lastPatrolAt: tz("last_patrol_at"),
  lastPoint: geometry("last_point", "Point"),
  nextDueAt: tz("next_due_at"),
  alertedStreak: smallint("alerted_streak").notNull().default(0),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/** One small row per tick, refused ones included (Timescale hypertable, append-only). */
export const patrolLogs = pgTable(
  "patrol_logs",
  {
    time: tz("time").notNull(),
    id: uuid("id").notNull(),
    tenantId: uuid("tenant_id").notNull(),
    assignmentId: uuid("assignment_id"),
    guardId: uuid("guard_id").notNull(),
    siteId: uuid("site_id"),
    deviceId: uuid("device_id"),
    slot: smallint("slot"),
    status: text("status", { enum: ["ON_TIME", "LATE", "REFUSED"] }).notNull(),
    decision: text("decision", { enum: ["accepted", "flagged", "rejected"] }).notNull(),
    point: geometry("point", "Point"),
    accuracyM: real("accuracy_m"),
    distanceM: real("distance_m"),
    timeSource: text("time_source").notNull(),
    receivedAt: tz("received_at").notNull(),
    verificationScore: smallint("verification_score").notNull(),
    reasons: jsonb("reasons").$type<string[]>().notNull().default([]),
    issueCodes: smallint("issue_codes").notNull().default(0),
    comment: text("comment"),
    photoKey: text("photo_key"),
    voiceKey: text("voice_key"),
    voiceSeconds: real("voice_seconds"),
    checkpointIds: uuid("checkpoint_ids").array(),
    payload: text("payload").notNull(),
    signature: text("signature").notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.id, t.time] })],
);

/**
 * Things a supervisor must see. Phase 5: missed patrols and reported issues; Phase 6: left site,
 * tracking lost, presence check missed (Phase 7: the ladder).
 */
export const alerts = pgTable("alerts", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  kind: text("kind", {
    enum: [
      "late",
      "absent",
      "sos",
      "wellness_missed",
      "left_site",
      "tracking_lost",
      "presence_missed",
      "patrol_missed",
      "patrol_issue",
      "fake_gps",
    ],
  }).notNull(),
  priority: text("priority", { enum: ["high", "low"] }).notNull(),
  siteId: uuid("site_id"),
  guardId: uuid("guard_id"),
  assignmentId: uuid("assignment_id"),
  data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
  createdAt: createdAt(),
  resolvedAt: tz("resolved_at"),
  resolvedBy: uuid("resolved_by"),
  /** Phase 7: the ladder (spec §14). */
  status: text("status", { enum: ["open", "acknowledged", "resolved"] })
    .notNull()
    .default("open"),
  acknowledgedAt: tz("acknowledged_at"),
  acknowledgedBy: uuid("acknowledged_by"),
  step: smallint("step").notNull().default(0),
  repeats: smallint("repeats").notNull().default(0),
  nextStepAt: tz("next_step_at").default(sql`now()`),
  timeline: jsonb("timeline").$type<Record<string, unknown>[]>().notNull().default([]),
  resolveNote: text("resolve_note"),
  updatedAt: updatedAt(),
});

/** Every message sent (or skipped) — metering, de-duplication, the alert timeline (Phase 7). */
export const notificationsLog = pgTable("notifications_log", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  userId: uuid("user_id"),
  alertId: uuid("alert_id"),
  step: smallint("step"),
  channel: text("channel", { enum: ["push", "webpush", "whatsapp", "sms", "email"] }).notNull(),
  template: text("template").notNull(),
  dedupKey: text("dedup_key").notNull(),
  digestId: uuid("digest_id"),
  status: text("status", {
    enum: ["queued", "sent", "delivered", "read", "failed", "skipped"],
  })
    .notNull()
    .default("queued"),
  skipReason: text("skip_reason"),
  providerId: text("provider_id"),
  toMasked: text("to_masked"),
  error: text("error"),
  billable: boolean("billable").notNull().default(false),
  createdAt: createdAt(),
  sentAt: tz("sent_at"),
  updatedAt: updatedAt(),
});

/** Browser alerts (Web Push) for the admin website (Phase 7). */
export const webPushSubscriptions = pgTable("web_push_subscriptions", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  userId: uuid("user_id").notNull(),
  endpoint: text("endpoint").notNull(),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  userAgent: text("user_agent"),
  createdAt: createdAt(),
  lastUsedAt: tz("last_used_at"),
});

// ── Phase 6: live tracking (spec §9.7, §15) ─────────────────────────────────────────────────────

/** One row per kept fix, only during shifts (Timescale hypertable, append-only, kept 90 days). */
export const locationPings = pgTable("location_pings", {
  time: tz("time").notNull(),
  tenantId: uuid("tenant_id").notNull(),
  guardId: uuid("guard_id").notNull(),
  assignmentId: uuid("assignment_id").notNull(),
  batchId: uuid("batch_id").notNull(),
  seq: smallint("seq").notNull(),
  point: geometry("point", "Point").notNull(),
  accuracyM: real("accuracy_m").notNull(),
  speed: real("speed"),
  batteryPct: smallint("battery_pct"),
  isMock: boolean("is_mock").notNull().default(false),
  receivedAt: tz("received_at").notNull(),
});

/** One row per shift from clock-in: the live picture (zone, tracking, last point, presence checks). */
export const shiftPresence = pgTable("shift_presence", {
  assignmentId: uuid("assignment_id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  guardId: uuid("guard_id").notNull(),
  siteId: uuid("site_id").notNull(),
  startAt: tz("start_at").notNull(),
  endAt: tz("end_at").notNull(),
  clockedInAt: tz("clocked_in_at").notNull(),
  clockedOutAt: tz("clocked_out_at"),
  graceMin: smallint("grace_min").notNull(),
  lostMin: smallint("lost_min").notNull(),
  bufferM: smallint("buffer_m").notNull(),
  uploadS: smallint("upload_s").notNull(),
  zone: text("zone", { enum: ["unknown", "inside", "outside", "left"] })
    .notNull()
    .default("unknown"),
  outsideSince: tz("outside_since"),
  tracking: text("tracking", { enum: ["ok", "lost"] })
    .notNull()
    .default("ok"),
  lastPingAt: tz("last_ping_at"),
  lastPoint: geometry("last_point", "Point"),
  lastAccuracyM: real("last_accuracy_m"),
  lastBattery: smallint("last_battery"),
  lastSpeed: real("last_speed"),
  mockPoints: integer("mock_points").notNull().default(0),
  leftAlertId: uuid("left_alert_id"),
  lostAlertId: uuid("lost_alert_id"),
  presencePlan: tz("presence_plan")
    .array()
    .notNull()
    .default(sql`'{}'`),
  answerMin: smallint("answer_min").notNull().default(3),
  presenceCheckId: uuid("presence_check_id"),
  presenceRequestedAt: tz("presence_requested_at"),
  presenceDueBy: tz("presence_due_by"),
  presenceAnswered: smallint("presence_answered").notNull().default(0),
  presenceMissed: smallint("presence_missed").notNull().default(0),
  nextCheckAt: tz("next_check_at"),
  /** Phase 7: last "I'm safe" (or the clock-in) for wellness checks. */
  wellnessLastAt: tz("wellness_last_at"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const PRESENCE_EVENT_KINDS = [
  "ZONE_EXIT",
  "ZONE_RETURN",
  "TRACKING_LOST",
  "TRACKING_RESUMED",
  "PRESENCE_REQUESTED",
  "PRESENCE_ANSWERED",
  "PRESENCE_MISSED",
] as const;

/** What the server worked out from the points (append-only; phone-signed events stay in attendance). */
export const presenceEvents = pgTable("presence_events", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  assignmentId: uuid("assignment_id").notNull(),
  guardId: uuid("guard_id").notNull(),
  siteId: uuid("site_id").notNull(),
  type: text("type", { enum: PRESENCE_EVENT_KINDS }).notNull(),
  at: tz("at").notNull(),
  point: geometry("point", "Point"),
  data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
  createdAt: createdAt(),
});

// ── Phase 8: pay (spec §11), leave, holidays, client portal ───────────────────────────────────────
export const leaveEntries = pgTable("leave_entries", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  userId: uuid("user_id").notNull(),
  startDate: date("start_date").notNull(),
  endDate: date("end_date").notNull(),
  kind: text("kind", { enum: ["annual", "sick", "family", "unpaid", "other"] }).notNull(),
  paid: boolean("paid").notNull(),
  reason: text("reason"),
  createdBy: uuid("created_by"),
  createdAt: createdAt(),
  cancelledAt: tz("cancelled_at"),
  cancelledBy: uuid("cancelled_by"),
  updatedAt: updatedAt(),
});

export const publicHolidays = pgTable("public_holidays", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  date: date("date").notNull(),
  name: text("name").notNull(),
  createdBy: uuid("created_by"),
  createdAt: createdAt(),
});

export const payAdjustments = pgTable("pay_adjustments", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  userId: uuid("user_id").notNull(),
  kind: text("kind", {
    enum: ["advance", "loan", "uniform", "other_deduction", "bonus", "allowance", "correction"],
  }).notNull(),
  direction: text("direction", { enum: ["add", "deduct"] }).notNull(),
  totalMinor: bigint("total_minor", { mode: "bigint" }).notNull(),
  currency: char("currency", { length: 3 }).notNull(),
  instalments: smallint("instalments").notNull().default(1),
  startPeriod: char("start_period", { length: 7 }).notNull(),
  description: text("description").notNull(),
  sourcePeriod: char("source_period", { length: 7 }),
  createdBy: uuid("created_by"),
  createdAt: createdAt(),
  cancelledAt: tz("cancelled_at"),
  cancelledBy: uuid("cancelled_by"),
  cancelReason: text("cancel_reason"),
  updatedAt: updatedAt(),
});

export const payWaivers = pgTable("pay_waivers", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  assignmentId: uuid("assignment_id").notNull(),
  userId: uuid("user_id").notNull(),
  rule: text("rule", { enum: ["absent", "late", "left_early", "missed_patrols"] }).notNull(),
  reason: text("reason").notNull(),
  createdBy: uuid("created_by"),
  createdAt: createdAt(),
  revokedAt: tz("revoked_at"),
  revokedBy: uuid("revoked_by"),
  updatedAt: updatedAt(),
});

export const payPeriods = pgTable("pay_periods", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  year: smallint("year").notNull(),
  month: smallint("month").notNull(),
  status: text("status", { enum: ["open", "locked"] })
    .notNull()
    .default("open"),
  currency: char("currency", { length: 3 }).notNull(),
  totals: jsonb("totals").$type<Record<string, unknown>>(),
  reconciliation: jsonb("reconciliation").$type<Record<string, unknown>>(),
  lockedAt: tz("locked_at"),
  lockedBy: uuid("locked_by"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const payRunningTotals = pgTable(
  "pay_running_totals",
  {
    tenantId: uuid("tenant_id").notNull(),
    userId: uuid("user_id").notNull(),
    year: smallint("year").notNull(),
    month: smallint("month").notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    ok: boolean("ok").notNull().default(true),
    problem: text("problem"),
    baseMinor: bigint("base_minor", { mode: "bigint" }).notNull().default(0n),
    addedMinor: bigint("added_minor", { mode: "bigint" }).notNull().default(0n),
    takenOffMinor: bigint("taken_off_minor", { mode: "bigint" }).notNull().default(0n),
    grossMinor: bigint("gross_minor", { mode: "bigint" }).notNull().default(0n),
    netMinor: bigint("net_minor", { mode: "bigint" }).notNull().default(0n),
    dailyWageMinor: bigint("daily_wage_minor", { mode: "bigint" }).notNull().default(0n),
    salaryMinor: bigint("salary_minor", { mode: "bigint" }).notNull().default(0n),
    daysWorked: smallint("days_worked").notNull().default(0),
    absentDays: smallint("absent_days").notNull().default(0),
    leaveDays: smallint("leave_days").notNull().default(0),
    lateMinutes: integer("late_minutes").notNull().default(0),
    earlyLeaveMinutes: integer("early_leave_minutes").notNull().default(0),
    missedPatrols: integer("missed_patrols").notNull().default(0),
    extraShifts: smallint("extra_shifts").notNull().default(0),
    pendingShifts: smallint("pending_shifts").notNull().default(0),
    capped: boolean("capped").notNull().default(false),
    warn: boolean("warn").notNull().default(false),
    estimate: boolean("estimate").notNull().default(true),
    lines: jsonb("lines").$type<StoredPayLine[]>().notNull().default([]),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.userId, t.year, t.month] })],
);

export const payDirty = pgTable(
  "pay_dirty",
  {
    tenantId: uuid("tenant_id").notNull(),
    userId: uuid("user_id").notNull(),
    year: smallint("year").notNull(),
    month: smallint("month").notNull(),
    queuedAt: tz("queued_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.userId, t.year, t.month] })],
);

/** A pay line as stored in JSON (bigints as digit strings). */
export interface StoredPayLine {
  code: string;
  amountMinor: string;
  date: string | null;
  assignmentId: string | null;
  adjustmentId: string | null;
  quantity: number;
  detail: Record<string, string | number>;
  waived: { reason: string; originalMinor: string } | null;
}

export const payslips = pgTable("payslips", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  periodId: uuid("period_id").notNull(),
  userId: uuid("user_id").notNull(),
  currency: char("currency", { length: 3 }).notNull(),
  baseMinor: bigint("base_minor", { mode: "bigint" }).notNull(),
  addedMinor: bigint("added_minor", { mode: "bigint" }).notNull(),
  takenOffMinor: bigint("taken_off_minor", { mode: "bigint" }).notNull(),
  grossMinor: bigint("gross_minor", { mode: "bigint" }).notNull(),
  netMinor: bigint("net_minor", { mode: "bigint" }).notNull(),
  summary: jsonb("summary").$type<Record<string, unknown>>().notNull(),
  dailyWages: jsonb("daily_wages").$type<Record<string, unknown>[]>().notNull(),
  rules: jsonb("rules").$type<Record<string, unknown>>().notNull(),
  staff: jsonb("staff").$type<Record<string, unknown>>().notNull(),
  createdAt: createdAt(),
});

export const payrollLines = pgTable("payroll_lines", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  periodId: uuid("period_id").notNull(),
  payslipId: uuid("payslip_id").notNull(),
  userId: uuid("user_id").notNull(),
  code: text("code").notNull(),
  amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
  quantity: integer("quantity").notNull(),
  lineDate: date("line_date"),
  assignmentId: uuid("assignment_id"),
  adjustmentId: uuid("adjustment_id"),
  detail: jsonb("detail").$type<Record<string, string | number>>().notNull().default({}),
  waived: jsonb("waived").$type<{ reason: string; originalMinor: string } | null>(),
  createdAt: createdAt(),
});

export const payQuestions = pgTable("pay_questions", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  userId: uuid("user_id").notNull(),
  period: char("period", { length: 7 }).notNull(),
  message: text("message").notNull(),
  createdAt: createdAt(),
  answeredAt: tz("answered_at"),
  answeredBy: uuid("answered_by"),
  answer: text("answer"),
  updatedAt: updatedAt(),
});

// ── Phase 9: plans, usage, invoices, support sessions ────────────────────────────────────────────

export const plans = pgTable("plans", {
  code: text("code").primaryKey(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  isTrial: boolean("is_trial").notNull().default(false),
  prices: jsonb("prices").$type<Record<string, string>>().notNull(),
  features: jsonb("features").$type<Record<string, boolean>>().notNull(),
  limits: jsonb("limits").$type<Record<string, number | null>>().notNull(),
  archivedAt: tz("archived_at"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const platformSettings = pgTable("platform_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").$type<Record<string, unknown>>().notNull(),
  updatedAt: updatedAt(),
});

export const usageDaily = pgTable(
  "usage_daily",
  {
    tenantId: uuid("tenant_id").notNull(),
    date: date("date").notNull(),
    activeGuards: integer("active_guards").notNull(),
    guardAccounts: integer("guard_accounts").notNull(),
    sites: integer("sites").notNull(),
    storageBytes: bigint("storage_bytes", { mode: "bigint" }),
    messages: integer("messages").notNull(),
    lastActivityAt: tz("last_activity_at"),
    status: text("status").notNull(),
    planCode: text("plan_code").notNull(),
    billable: boolean("billable").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.date] })],
);

export interface StoredInvoiceLine {
  kind: "guards" | "manual";
  description: string;
  quantityHundredths: number | null;
  unitMinor: string | null;
  amountMinor: string;
}

export const invoices = pgTable("invoices", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  number: text("number"),
  year: smallint("year").notNull(),
  month: smallint("month").notNull(),
  status: text("status", { enum: ["draft", "issued", "paid", "void"] }).notNull(),
  currency: char("currency", { length: 3 }).notNull(),
  planCode: text("plan_code").notNull(),
  lines: jsonb("lines").$type<StoredInvoiceLine[]>().notNull(),
  totalMinor: bigint("total_minor", { mode: "bigint" }).notNull(),
  paidMinor: bigint("paid_minor", { mode: "bigint" }).notNull(),
  activeGuardDays: integer("active_guard_days").notNull(),
  problem: text("problem"),
  issuedAt: tz("issued_at"),
  dueAt: tz("due_at"),
  paidAt: tz("paid_at"),
  voidedAt: tz("voided_at"),
  voidReason: text("void_reason"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const invoicePayments = pgTable("invoice_payments", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  invoiceId: uuid("invoice_id").notNull(),
  amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
  method: text("method", { enum: ["bank", "mobile_money", "cash", "other"] }).notNull(),
  reference: text("reference").notNull(),
  paidOn: date("paid_on").notNull(),
  note: text("note"),
  recordedBy: uuid("recorded_by"),
  createdAt: createdAt(),
});

export const impersonationSessions = pgTable("impersonation_sessions", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  platformUserId: uuid("platform_user_id").notNull(),
  platformUserName: text("platform_user_name").notNull(),
  reason: text("reason").notNull(),
  asUserId: uuid("as_user_id").notNull(),
  codeHash: text("code_hash"),
  startedAt: tz("started_at").notNull(),
  expiresAt: tz("expires_at").notNull(),
  endedAt: tz("ended_at"),
  endedBy: text("ended_by", { enum: ["support", "expired", "platform"] }),
});
