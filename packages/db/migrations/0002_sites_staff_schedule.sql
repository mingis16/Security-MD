-- Phase 2: clients, sites (+ boundary), posts, checkpoints, supervisor site scopes, salary history,
-- shift patterns, shifts, assignments and staff imports.
-- Same rules as 0001: tenant_id NOT NULL, indexes lead with tenant_id, app.enable_tenant_rls().
-- Child rows reference parents by (tenant_id, id), so a row can never point at another tenant's data.

-- btree_gist lets GiST indexes include tenant_id (uuid) next to geometry / time ranges.
-- It is a "trusted" extension: the schema owner may create it without superuser.
CREATE EXTENSION IF NOT EXISTS btree_gist;
--> statement-breakpoint

-- ── clients (the agency's customers) ──────────────────────────────────────────────────────────────
CREATE TABLE clients (
  id            uuid PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants (id),
  name          text NOT NULL CHECK (length(name) BETWEEN 2 AND 120),
  contact_name  text,
  contact_phone text,
  contact_email text CHECK (contact_email = lower(contact_email)),
  notes         text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  deleted_at    timestamptz,
  UNIQUE (tenant_id, id)
);
--> statement-breakpoint
CREATE INDEX clients_tenant_name_idx ON clients (tenant_id, name) WHERE deleted_at IS NULL;
--> statement-breakpoint
CALL app.enable_tenant_rls('clients');
--> statement-breakpoint
CALL app.track_updated_at('clients');
--> statement-breakpoint

-- ── sites ─────────────────────────────────────────────────────────────────────────────────────────
CREATE TABLE sites (
  id                   uuid PRIMARY KEY,
  tenant_id            uuid NOT NULL REFERENCES tenants (id),
  client_id            uuid,
  name                 text NOT NULL CHECK (length(name) BETWEEN 2 AND 120),
  address              text,
  timezone             text NOT NULL,
  -- Site boundary ("geofence" in code). SRID 4326; distances use ::geography casts (spec §8).
  geofence             geometry(Polygon, 4326) NOT NULL CHECK (ST_IsValid(geofence)),
  center               geometry(Point, 4326) NOT NULL,
  -- Set when drawn as a circle, so it can be edited as one again.
  radius_m             integer CHECK (radius_m BETWEEN 10 AND 2000),
  indoor               boolean NOT NULL DEFAULT false,
  accuracy_threshold_m smallint CHECK (accuracy_threshold_m BETWEEN 10 AND 200),
  -- null = same as company (spec §10.1).
  patrol_overrides     jsonb,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  deleted_at           timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, client_id) REFERENCES clients (tenant_id, id)
);
--> statement-breakpoint
CREATE INDEX sites_tenant_name_idx ON sites (tenant_id, name) WHERE deleted_at IS NULL;
--> statement-breakpoint
CREATE INDEX sites_tenant_client_idx ON sites (tenant_id, client_id);
--> statement-breakpoint
CREATE INDEX sites_tenant_geofence_gist ON sites USING gist (tenant_id, geofence);
--> statement-breakpoint
CALL app.enable_tenant_rls('sites');
--> statement-breakpoint
CALL app.track_updated_at('sites');
--> statement-breakpoint

-- ── posts (positions within a site, with post orders) ─────────────────────────────────────────────
CREATE TABLE posts (
  id               uuid PRIMARY KEY,
  tenant_id        uuid NOT NULL REFERENCES tenants (id),
  site_id          uuid NOT NULL,
  name             text NOT NULL CHECK (length(name) BETWEEN 2 AND 120),
  instructions     text CHECK (length(instructions) <= 4000),
  patrol_overrides jsonb,
  sort_order       smallint NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, site_id) REFERENCES sites (tenant_id, id)
);
--> statement-breakpoint
CREATE INDEX posts_tenant_site_idx ON posts (tenant_id, site_id, sort_order);
--> statement-breakpoint
CALL app.enable_tenant_rls('posts');
--> statement-breakpoint
CALL app.track_updated_at('posts');
--> statement-breakpoint

-- ── checkpoints (QR/NFC tags on a patrol route) ───────────────────────────────────────────────────
CREATE TABLE checkpoints (
  id          uuid PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants (id),
  post_id     uuid NOT NULL,
  label       text NOT NULL CHECK (length(label) BETWEEN 1 AND 80),
  -- Random id printed in the QR code; reveals nothing.
  tag_uid     text NOT NULL CHECK (tag_uid ~ '^[A-Z2-7]{16}$'),
  location    geometry(Point, 4326),
  route_order smallint NOT NULL DEFAULT 0,
  -- Per-tag secret for signed scan payloads (Phases 4–5), encrypted with AUTH_DATA_KEY.
  secret_enc  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, post_id) REFERENCES posts (tenant_id, id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX checkpoints_tenant_tag_key ON checkpoints (tenant_id, tag_uid);
--> statement-breakpoint
CREATE INDEX checkpoints_tenant_post_idx ON checkpoints (tenant_id, post_id, route_order);
--> statement-breakpoint
CALL app.enable_tenant_rls('checkpoints');
--> statement-breakpoint
CALL app.track_updated_at('checkpoints');
--> statement-breakpoint

-- ── users: a guard's main site (decides which supervisors see them, DECISIONS D-026) ──────────────
ALTER TABLE users ADD COLUMN home_site_id uuid;
--> statement-breakpoint
ALTER TABLE users
  ADD CONSTRAINT users_home_site_fk FOREIGN KEY (tenant_id, home_site_id) REFERENCES sites (tenant_id, id);
--> statement-breakpoint
CREATE INDEX users_tenant_home_site_idx ON users (tenant_id, home_site_id) WHERE home_site_id IS NOT NULL;
--> statement-breakpoint

-- ── user_site_scopes (supervisors / client viewers see only these sites, spec §6) ─────────────────
CREATE TABLE user_site_scopes (
  id         uuid PRIMARY KEY,
  tenant_id  uuid NOT NULL REFERENCES tenants (id),
  user_id    uuid NOT NULL,
  site_id    uuid NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, site_id) REFERENCES sites (tenant_id, id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE UNIQUE INDEX user_site_scopes_key ON user_site_scopes (tenant_id, user_id, site_id);
--> statement-breakpoint
CREATE INDEX user_site_scopes_site_idx ON user_site_scopes (tenant_id, site_id);
--> statement-breakpoint
CALL app.enable_tenant_rls('user_site_scopes');
--> statement-breakpoint

-- ── staff_compensation (salary history; append-only, never overwritten — spec §11.1) ──────────────
CREATE TABLE staff_compensation (
  id             uuid PRIMARY KEY,
  tenant_id      uuid NOT NULL REFERENCES tenants (id),
  user_id        uuid NOT NULL,
  effective_from date NOT NULL,
  amount_minor   bigint NOT NULL CHECK (amount_minor > 0),
  currency       char(3) NOT NULL,
  -- [{ kind: transport|food|risk|other, label?, amountMinor: "digits" }]
  allowances     jsonb NOT NULL DEFAULT '[]'::jsonb,
  reason         text,
  source         text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'import')),
  created_by     uuid,
  created_at     timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id)
);
--> statement-breakpoint
CREATE INDEX staff_compensation_user_idx
  ON staff_compensation (tenant_id, user_id, effective_from DESC, created_at DESC);
--> statement-breakpoint
CALL app.enable_tenant_rls('staff_compensation');
--> statement-breakpoint
CALL app.make_append_only('staff_compensation');
--> statement-breakpoint

-- ── roster_templates (shift patterns that generate shifts ahead of time) ──────────────────────────
CREATE TABLE roster_templates (
  id               uuid PRIMARY KEY,
  tenant_id        uuid NOT NULL REFERENCES tenants (id),
  site_id          uuid NOT NULL,
  post_id          uuid,
  name             text NOT NULL CHECK (length(name) BETWEEN 2 AND 80),
  start_time       time NOT NULL,
  duration_minutes smallint NOT NULL CHECK (duration_minutes BETWEEN 60 AND 1440),
  required_guards  smallint NOT NULL DEFAULT 1 CHECK (required_guards BETWEEN 1 AND 20),
  -- { kind: daily } | { kind: weekdays, days: [0..6] } | { kind: rotation, onDays, offDays, anchorDate }
  rule             jsonb NOT NULL,
  active_from      date NOT NULL,
  active_until     date CHECK (active_until IS NULL OR active_until >= active_from),
  -- Guards who work this pattern (added to each new shift automatically).
  guard_ids        uuid[] NOT NULL DEFAULT '{}',
  generated_until  date,
  created_by       uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, site_id) REFERENCES sites (tenant_id, id),
  FOREIGN KEY (tenant_id, post_id) REFERENCES posts (tenant_id, id)
);
--> statement-breakpoint
CREATE INDEX roster_templates_site_idx ON roster_templates (tenant_id, site_id) WHERE deleted_at IS NULL;
--> statement-breakpoint
CALL app.enable_tenant_rls('roster_templates');
--> statement-breakpoint
CALL app.track_updated_at('roster_templates');
--> statement-breakpoint

-- ── shifts ────────────────────────────────────────────────────────────────────────────────────────
CREATE TABLE shifts (
  id              uuid PRIMARY KEY,
  tenant_id       uuid NOT NULL REFERENCES tenants (id),
  site_id         uuid NOT NULL,
  post_id         uuid,
  template_id     uuid,
  start_at        timestamptz NOT NULL,
  end_at          timestamptz NOT NULL,
  required_guards smallint NOT NULL DEFAULT 1 CHECK (required_guards BETWEEN 1 AND 20),
  status          text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'cancelled')),
  cancel_reason   text,
  -- Offered to eligible guards; the first to accept gets it (spec §12.2).
  is_open         boolean NOT NULL DEFAULT false,
  notes           text,
  created_by      uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (end_at > start_at AND end_at <= start_at + interval '24 hours'),
  FOREIGN KEY (tenant_id, site_id) REFERENCES sites (tenant_id, id),
  FOREIGN KEY (tenant_id, post_id) REFERENCES posts (tenant_id, id),
  FOREIGN KEY (tenant_id, template_id) REFERENCES roster_templates (tenant_id, id)
);
--> statement-breakpoint
-- Generating a pattern twice never makes duplicate shifts.
CREATE UNIQUE INDEX shifts_template_start_key ON shifts (tenant_id, template_id, start_at)
  WHERE template_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX shifts_tenant_site_start_idx ON shifts (tenant_id, site_id, start_at);
--> statement-breakpoint
CREATE INDEX shifts_tenant_open_idx ON shifts (tenant_id, start_at) WHERE is_open AND status = 'scheduled';
--> statement-breakpoint
CALL app.enable_tenant_rls('shifts');
--> statement-breakpoint
CALL app.track_updated_at('shifts');
--> statement-breakpoint

-- ── shift_assignments ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE shift_assignments (
  id                  uuid PRIMARY KEY,
  tenant_id           uuid NOT NULL REFERENCES tenants (id),
  shift_id            uuid NOT NULL,
  guard_id            uuid NOT NULL,
  -- Copied from the shift so the overlap rule below can be enforced by the database.
  start_at            timestamptz NOT NULL,
  end_at              timestamptz NOT NULL,
  status              text NOT NULL DEFAULT 'scheduled'
                        CHECK (status IN ('scheduled', 'confirmed', 'on_duty', 'completed', 'late',
                                          'no_show', 'replaced', 'cancelled', 'on_leave')),
  source              text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'template', 'open_shift')),
  is_secondary        boolean NOT NULL DEFAULT false,
  is_overtime         boolean NOT NULL DEFAULT false,
  needs_approval      boolean NOT NULL DEFAULT false,
  approved_by         uuid,
  approved_at         timestamptz,
  replaced_by         uuid,
  late_minutes        integer,
  early_leave_minutes integer,
  final_outcome       text,
  created_by          uuid,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CHECK (end_at > start_at),
  FOREIGN KEY (tenant_id, shift_id) REFERENCES shifts (tenant_id, id),
  FOREIGN KEY (tenant_id, guard_id) REFERENCES users (tenant_id, id)
);
--> statement-breakpoint
-- One guard can never be booked on two overlapping shifts (DECISIONS D-024). Back-to-back is allowed
-- ('[)' ranges), which is how a second shift works.
ALTER TABLE shift_assignments ADD CONSTRAINT shift_assignments_no_overlap
  EXCLUDE USING gist (tenant_id WITH =, guard_id WITH =, tstzrange(start_at, end_at, '[)') WITH &&)
  WHERE (status NOT IN ('cancelled', 'replaced'));
--> statement-breakpoint
CREATE UNIQUE INDEX shift_assignments_one_per_shift ON shift_assignments (tenant_id, shift_id, guard_id)
  WHERE status NOT IN ('cancelled', 'replaced');
--> statement-breakpoint
CREATE INDEX shift_assignments_guard_time_idx ON shift_assignments (tenant_id, guard_id, start_at);
--> statement-breakpoint
CREATE INDEX shift_assignments_shift_idx ON shift_assignments (tenant_id, shift_id);
--> statement-breakpoint
CALL app.enable_tenant_rls('shift_assignments');
--> statement-breakpoint
CALL app.track_updated_at('shift_assignments');
--> statement-breakpoint

-- ── import_jobs (bulk staff import: preview → dry run → run in the worker) ────────────────────────
CREATE TABLE import_jobs (
  id            uuid PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants (id),
  kind          text NOT NULL DEFAULT 'staff' CHECK (kind IN ('staff')),
  status        text NOT NULL DEFAULT 'previewed'
                  CHECK (status IN ('previewed', 'queued', 'running', 'done', 'failed', 'cancelled')),
  file_name     text NOT NULL,
  file_key      text,
  total_rows    integer NOT NULL DEFAULT 0,
  valid_rows    integer NOT NULL DEFAULT 0,
  -- Checked rows waiting to be imported (only valid ones).
  rows          jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- [{ row, column, message }] in plain words.
  errors        jsonb NOT NULL DEFAULT '[]'::jsonb,
  summary       jsonb NOT NULL DEFAULT '{}'::jsonb,
  processed     integer NOT NULL DEFAULT 0,
  created_count integer NOT NULL DEFAULT 0,
  updated_count integer NOT NULL DEFAULT 0,
  failed_count  integer NOT NULL DEFAULT 0,
  created_by    uuid,
  started_at    timestamptz,
  finished_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX import_jobs_tenant_created_idx ON import_jobs (tenant_id, created_at DESC);
--> statement-breakpoint
CALL app.enable_tenant_rls('import_jobs');
--> statement-breakpoint
CALL app.track_updated_at('import_jobs');
