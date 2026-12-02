-- Phase 1: tenants, users, sessions, invitations, devices, audit log, platform staff.
-- Hand-written SQL (DECISIONS D-004). Enums are text + CHECK so new values don't need type migrations (D-011).
-- Every tenant table: tenant_id NOT NULL, indexes lead with tenant_id, app.enable_tenant_rls() (spec §7).

-- ── tenants ──────────────────────────────────────────────────────────────────────────────────────
CREATE TABLE tenants (
  id                      uuid PRIMARY KEY,
  name                    text NOT NULL CHECK (length(name) BETWEEN 2 AND 120),
  slug                    text NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  status                  text NOT NULL DEFAULT 'trial'
                            CHECK (status IN ('trial', 'active', 'past_due', 'suspended', 'archived')),
  status_reason           text,
  plan_code               text NOT NULL DEFAULT 'trial',
  trial_ends_at           timestamptz,
  country                 char(2) NOT NULL,
  timezone                text NOT NULL,
  currency                char(3) NOT NULL,
  locale                  text NOT NULL DEFAULT 'en',
  branding                jsonb NOT NULL DEFAULT '{}'::jsonb,
  settings                jsonb NOT NULL DEFAULT '{}'::jsonb,
  onboarding_step         smallint NOT NULL DEFAULT 0,
  onboarding_completed_at timestamptz,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  deleted_at              timestamptz
);
--> statement-breakpoint
CREATE UNIQUE INDEX tenants_slug_key ON tenants (slug);
--> statement-breakpoint
CALL app.track_updated_at('tenants');
--> statement-breakpoint
-- A tenant sees only its own row. (The tenants table has no tenant_id column: its id IS the tenant.)
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON tenants
  USING (id = app.current_tenant_id()) WITH CHECK (id = app.current_tenant_id());
--> statement-breakpoint
-- Only the platform role creates/deletes tenants or changes status/plan. The app role may edit the
-- company profile and settings of its own tenant, nothing else (column-level grant).
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON tenants FROM guardops_app;
--> statement-breakpoint
GRANT UPDATE (name, country, timezone, currency, locale, branding, settings, onboarding_step,
              onboarding_completed_at, updated_at) ON tenants TO guardops_app;
--> statement-breakpoint

-- ── users (tenant staff: owners, admins, supervisors, payroll, guards, client viewers) ─────────────
CREATE TABLE users (
  id                  uuid PRIMARY KEY,
  tenant_id           uuid NOT NULL REFERENCES tenants (id),
  role                text NOT NULL
                        CHECK (role IN ('OWNER', 'ADMIN', 'OPS_MANAGER', 'SUPERVISOR', 'PAYROLL', 'GUARD', 'CLIENT_VIEWER')),
  status              text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  full_name           text NOT NULL CHECK (length(full_name) BETWEEN 2 AND 120),
  email               text CHECK (email = lower(email)),
  phone               text,
  badge_number        text,
  password_hash       text,
  pin_hash            text,
  mfa_secret_enc      text,
  mfa_enabled_at      timestamptz,
  mfa_last_step       bigint,
  failed_logins       smallint NOT NULL DEFAULT 0,
  locked_until        timestamptz,
  last_login_at       timestamptz,
  preferred_language  text NOT NULL DEFAULT 'en',
  reference_photo_key text,
  employment_start    date,
  employment_end      date,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  deleted_at          timestamptz,
  -- Lets child tables use (tenant_id, user_id) foreign keys, so a row can never point at another
  -- tenant's user even through a bug.
  UNIQUE (tenant_id, id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX users_tenant_email_key ON users (tenant_id, email)
  WHERE email IS NOT NULL AND deleted_at IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX users_tenant_phone_key ON users (tenant_id, phone)
  WHERE phone IS NOT NULL AND deleted_at IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX users_tenant_badge_key ON users (tenant_id, badge_number)
  WHERE badge_number IS NOT NULL AND deleted_at IS NULL;
--> statement-breakpoint
CREATE INDEX users_tenant_role_name_idx ON users (tenant_id, role, full_name);
--> statement-breakpoint
CALL app.enable_tenant_rls('users');
--> statement-breakpoint
CALL app.track_updated_at('users');
--> statement-breakpoint

-- ── auth_lookups: the ONE global (non-tenant) table request code reads ────────────────────────────
-- Sign-in starts before we know the tenant. This table maps a keyed hash of an email address (or of a
-- guard activation code) to (tenant_id, user_id). It stores no emails, names or codes in clear text,
-- so even a query bug here reveals nothing readable. See DECISIONS D-012.
CREATE TABLE auth_lookups (
  kind       text NOT NULL CHECK (kind IN ('email', 'activation')),
  key_hash   bytea NOT NULL,
  tenant_id  uuid NOT NULL REFERENCES tenants (id),
  user_id    uuid NOT NULL,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, key_hash),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX auth_lookups_tenant_user_idx ON auth_lookups (tenant_id, user_id);
--> statement-breakpoint
REVOKE UPDATE, TRUNCATE ON auth_lookups FROM guardops_app;
--> statement-breakpoint

-- ── devices (one active device per guard; keypair binding arrives in Phase 3) ────────────────────
CREATE TABLE devices (
  id                 uuid PRIMARY KEY,
  tenant_id          uuid NOT NULL,
  user_id            uuid NOT NULL,
  platform           text NOT NULL CHECK (platform IN ('android', 'ios')),
  model              text,
  os_version         text,
  app_version        text,
  public_key         text,
  attestation_status text NOT NULL DEFAULT 'unchecked'
                       CHECK (attestation_status IN ('unchecked', 'passed', 'failed')),
  bound_at           timestamptz NOT NULL DEFAULT now(),
  revoked_at         timestamptz,
  last_seen_at       timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX devices_one_active_per_user ON devices (tenant_id, user_id) WHERE revoked_at IS NULL;
--> statement-breakpoint
CALL app.enable_tenant_rls('devices');
--> statement-breakpoint
CALL app.track_updated_at('devices');
--> statement-breakpoint

-- ── sessions (refresh tokens, stored hashed, rotated on every use) ───────────────────────────────
CREATE TABLE sessions (
  id                  uuid PRIMARY KEY,
  tenant_id           uuid NOT NULL,
  user_id             uuid NOT NULL,
  device_id           uuid,
  kind                text NOT NULL CHECK (kind IN ('web', 'device')),
  token_hash          bytea NOT NULL,
  previous_token_hash bytea,
  rotated_at          timestamptz,
  user_agent          text,
  ip                  inet,
  last_used_at        timestamptz NOT NULL DEFAULT now(),
  expires_at          timestamptz NOT NULL,
  revoked_at          timestamptz,
  revoked_reason      text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, device_id) REFERENCES devices (tenant_id, id)
);
--> statement-breakpoint
CREATE INDEX sessions_tenant_user_active_idx ON sessions (tenant_id, user_id) WHERE revoked_at IS NULL;
--> statement-breakpoint
CALL app.enable_tenant_rls('sessions');
--> statement-breakpoint
CALL app.track_updated_at('sessions');
--> statement-breakpoint

-- ── invitations (web users join by email link) ───────────────────────────────────────────────────
CREATE TABLE invitations (
  id          uuid PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants (id),
  email       text NOT NULL CHECK (email = lower(email)),
  full_name   text NOT NULL,
  role        text NOT NULL CHECK (role IN ('OWNER', 'ADMIN', 'OPS_MANAGER', 'SUPERVISOR', 'PAYROLL', 'CLIENT_VIEWER')),
  token_hash  bytea NOT NULL,
  invited_by  uuid,
  invited_by_platform boolean NOT NULL DEFAULT false,
  expires_at  timestamptz NOT NULL,
  accepted_at timestamptz,
  accepted_user_id uuid,
  revoked_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX invitations_one_open_per_email ON invitations (tenant_id, email)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;
--> statement-breakpoint
CREATE INDEX invitations_tenant_created_idx ON invitations (tenant_id, created_at DESC);
--> statement-breakpoint
CALL app.enable_tenant_rls('invitations');
--> statement-breakpoint
CALL app.track_updated_at('invitations');
--> statement-breakpoint

-- ── audit_logs (append-only, spec §9.8) ──────────────────────────────────────────────────────────
CREATE TABLE audit_logs (
  id          uuid PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants (id),
  actor_type  text NOT NULL CHECK (actor_type IN ('user', 'platform', 'system')),
  actor_id    uuid,
  actor_name  text,
  action      text NOT NULL,
  target_type text,
  target_id   uuid,
  request_id  text,
  ip          inet,
  user_agent  text,
  data        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
-- ids are UUID v7 (time-ordered), so (tenant_id, id DESC) serves "newest first" keyset pages.
CREATE INDEX audit_logs_tenant_id_desc_idx ON audit_logs (tenant_id, id DESC);
--> statement-breakpoint
CREATE INDEX audit_logs_tenant_target_idx ON audit_logs (tenant_id, target_type, target_id);
--> statement-breakpoint
CALL app.enable_tenant_rls('audit_logs');
--> statement-breakpoint
CALL app.make_append_only('audit_logs');
--> statement-breakpoint

-- ── Platform staff (the SaaS owner's team). Not tenant data: the app role has NO access at all. ───
CREATE TABLE platform_users (
  id             uuid PRIMARY KEY,
  email          text NOT NULL CHECK (email = lower(email)),
  full_name      text NOT NULL,
  role           text NOT NULL CHECK (role IN ('SUPER_ADMIN', 'PLATFORM_SUPPORT')),
  status         text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  password_hash  text NOT NULL,
  mfa_secret_enc text,
  mfa_enabled_at timestamptz,
  mfa_last_step  bigint,
  failed_logins  smallint NOT NULL DEFAULT 0,
  locked_until   timestamptz,
  last_login_at  timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX platform_users_email_key ON platform_users (email);
--> statement-breakpoint
CALL app.track_updated_at('platform_users');
--> statement-breakpoint

CREATE TABLE platform_sessions (
  id                  uuid PRIMARY KEY,
  user_id             uuid NOT NULL REFERENCES platform_users (id),
  token_hash          bytea NOT NULL,
  previous_token_hash bytea,
  rotated_at          timestamptz,
  user_agent          text,
  ip                  inet,
  last_used_at        timestamptz NOT NULL DEFAULT now(),
  expires_at          timestamptz NOT NULL,
  revoked_at          timestamptz,
  revoked_reason      text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX platform_sessions_user_active_idx ON platform_sessions (user_id) WHERE revoked_at IS NULL;
--> statement-breakpoint
CALL app.track_updated_at('platform_sessions');
--> statement-breakpoint

-- Every cross-tenant (platform role) action is recorded here (spec §7).
CREATE TABLE platform_audit_logs (
  id               uuid PRIMARY KEY,
  actor_type       text NOT NULL CHECK (actor_type IN ('platform', 'system')),
  actor_id         uuid,
  actor_name       text,
  action           text NOT NULL,
  target_tenant_id uuid,
  target_type      text,
  target_id        uuid,
  reason           text,
  request_id       text,
  ip               inet,
  data             jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX platform_audit_logs_time_idx ON platform_audit_logs (created_at DESC, id DESC);
--> statement-breakpoint
CREATE INDEX platform_audit_logs_tenant_idx ON platform_audit_logs (target_tenant_id, created_at DESC);
--> statement-breakpoint
CALL app.make_append_only('platform_audit_logs');
--> statement-breakpoint
REVOKE ALL ON platform_users, platform_sessions, platform_audit_logs FROM guardops_app;
