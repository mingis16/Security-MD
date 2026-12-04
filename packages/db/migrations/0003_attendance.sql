-- Phase 3: attendance events (clock in/out, SOS), time anchors for offline events, photo consent,
-- and job cursors for nightly clean-ups. Same rules as before: tenant_id NOT NULL, indexes lead with
-- tenant_id, app.enable_tenant_rls(), children reference parents by (tenant_id, id).

-- ── photo / biometric consent (spec §9.4), recorded when the guard activates the app ──────────────
ALTER TABLE users ADD COLUMN photo_consent_at timestamptz;
--> statement-breakpoint
ALTER TABLE users ADD COLUMN photo_consent_version smallint;
--> statement-breakpoint

-- Lets attendance events point at an assignment by (tenant_id, id), like every other child table.
ALTER TABLE shift_assignments ADD CONSTRAINT shift_assignments_tenant_id_id_key UNIQUE (tenant_id, id);
--> statement-breakpoint

-- ── attendance_events: append-only (spec §8, §9.8) ───────────────────────────────────────────────
-- Every verification signal is kept so a supervisor can see WHY something was flagged.
-- id = the UUID made on the phone, which is also the idempotency key.
CREATE TABLE attendance_events (
  id                   uuid PRIMARY KEY,
  tenant_id            uuid NOT NULL REFERENCES tenants (id),
  guard_id             uuid NOT NULL,
  device_id            uuid NOT NULL,
  assignment_id        uuid,
  shift_id             uuid,
  site_id              uuid,
  type                 text NOT NULL
                         CHECK (type IN ('CLOCK_IN', 'CLOCK_OUT', 'ZONE_EXIT', 'ZONE_RETURN', 'CHECKPOINT_SCAN',
                                         'PRESENCE_CHECK', 'SOS', 'WELLNESS_ACK', 'WELLNESS_MISSED',
                                         'TRACKING_LOST', 'TRACKING_RESUMED')),
  -- time (spec §9.5): the phone clock is stored but never trusted
  client_time          timestamptz,
  server_received_at   timestamptz NOT NULL DEFAULT now(),
  trusted_time         timestamptz NOT NULL,
  time_source          text NOT NULL CHECK (time_source IN ('server', 'monotonic_anchor', 'gnss', 'unverified')),
  boot_id              text,
  elapsed_ms           bigint,
  -- location and device
  location             geometry(Point, 4326),
  accuracy_m           real CHECK (accuracy_m >= 0),
  fix_time             timestamptz,
  distance_m           real CHECK (distance_m >= 0),
  is_mock              boolean NOT NULL DEFAULT false,
  -- STUB: 'unchecked' until Play Integrity / App Attest verdicts are verified (DECISIONS D-034).
  integrity_verdict    text NOT NULL DEFAULT 'unchecked'
                         CHECK (integrity_verdict IN ('unchecked', 'passed', 'failed')),
  signature_valid      boolean NOT NULL,
  was_offline          boolean NOT NULL DEFAULT false,
  -- identity (spec §9.4)
  selfie_key           text,
  selfie_sha256        text CHECK (selfie_sha256 ~ '^[0-9a-f]{64}$'),
  liveness_challenge   text,
  liveness_result      text CHECK (liveness_result IN ('passed', 'failed', 'not_required', 'missing')),
  face_match_score     real,
  -- verdict
  verification_score   smallint NOT NULL CHECK (verification_score BETWEEN 0 AND 100),
  verification_reasons jsonb NOT NULL DEFAULT '[]'::jsonb,
  decision             text NOT NULL CHECK (decision IN ('accepted', 'flagged', 'rejected')),
  -- evidence: the exact signed bytes and signature, so a verdict can be re-checked later
  app_version          text,
  payload              text NOT NULL CHECK (length(payload) <= 4096),
  signature            text NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, guard_id) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, device_id) REFERENCES devices (tenant_id, id),
  FOREIGN KEY (tenant_id, assignment_id) REFERENCES shift_assignments (tenant_id, id),
  FOREIGN KEY (tenant_id, site_id) REFERENCES sites (tenant_id, id)
);
--> statement-breakpoint
CREATE INDEX attendance_events_guard_time_idx ON attendance_events (tenant_id, guard_id, trusted_time DESC);
--> statement-breakpoint
CREATE INDEX attendance_events_assignment_idx ON attendance_events (tenant_id, assignment_id)
  WHERE assignment_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX attendance_events_site_time_idx ON attendance_events (tenant_id, site_id, trusted_time DESC);
--> statement-breakpoint
CREATE INDEX attendance_events_sos_idx ON attendance_events (tenant_id, server_received_at DESC)
  WHERE type = 'SOS';
--> statement-breakpoint
-- Nightly selfie clean-up walks this in order (job_cursors below).
CREATE INDEX attendance_events_selfie_age_idx ON attendance_events (tenant_id, server_received_at)
  WHERE selfie_key IS NOT NULL;
--> statement-breakpoint
CALL app.enable_tenant_rls('attendance_events');
--> statement-breakpoint
CALL app.make_append_only('attendance_events');
--> statement-breakpoint

-- ── device_time_anchors (spec §9.5) ──────────────────────────────────────────────────────────────
-- "At server time T, this phone's monotonic clock (for this boot) read E." Updated on every sync, so
-- events queued offline before a restart can still be dated after the phone comes back online.
CREATE TABLE device_time_anchors (
  id          uuid PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants (id),
  device_id   uuid NOT NULL,
  boot_id     text NOT NULL CHECK (length(boot_id) BETWEEN 1 AND 64),
  elapsed_ms  bigint NOT NULL CHECK (elapsed_ms >= 0),
  server_time timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, device_id, boot_id),
  FOREIGN KEY (tenant_id, device_id) REFERENCES devices (tenant_id, id)
);
--> statement-breakpoint
CALL app.enable_tenant_rls('device_time_anchors');
--> statement-breakpoint
CALL app.track_updated_at('device_time_anchors');
--> statement-breakpoint

-- ── job_cursors: where a nightly job got to, per company (e.g. selfie clean-up) ──────────────────
CREATE TABLE job_cursors (
  id          uuid PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants (id),
  name        text NOT NULL CHECK (name ~ '^[a-z][a-z0-9_.-]{1,60}$'),
  position    timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);
--> statement-breakpoint
CALL app.enable_tenant_rls('job_cursors');
--> statement-breakpoint
CALL app.track_updated_at('job_cursors');
