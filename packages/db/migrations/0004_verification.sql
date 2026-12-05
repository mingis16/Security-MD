-- Phase 4: verification engine. Reviews and corrections are separate append-only rows; the raw
-- attendance_events are never changed (spec §9.8). Same rules as before: tenant_id NOT NULL, indexes
-- lead with tenant_id, app.enable_tenant_rls(), children reference parents by (tenant_id, id).

-- ── extra evidence on events (columns added; existing rows keep the defaults) ─────────────────────
-- Random check (spec §9.4): decided once, at insert time, by the server.
ALTER TABLE attendance_events ADD COLUMN sampled boolean NOT NULL DEFAULT false;
--> statement-breakpoint
-- The post QR poster scanned at clock-in (spec §9.6), and what the server made of it.
ALTER TABLE attendance_events ADD COLUMN qr_checkpoint_id uuid;
--> statement-breakpoint
ALTER TABLE attendance_events ADD COLUMN qr_result text
  CHECK (qr_result IN ('valid', 'invalid', 'wrong_site'));
--> statement-breakpoint
-- The "Needs checking" list: flagged or randomly picked clock-ins/outs, newest first.
CREATE INDEX attendance_events_review_idx ON attendance_events (tenant_id, server_received_at DESC)
  WHERE (decision = 'flagged' OR sampled) AND type IN ('CLOCK_IN', 'CLOCK_OUT');
--> statement-breakpoint
-- Impossible-travel check looks up the guard's nearest earlier point.
CREATE INDEX attendance_events_guard_located_idx ON attendance_events (tenant_id, guard_id, trusted_time DESC)
  WHERE location IS NOT NULL AND decision <> 'rejected';
--> statement-breakpoint

-- ── attendance_reviews: a person approves or rejects a flagged event (append-only) ─────────────────
-- The latest row for an event wins; earlier ones stay as history.
CREATE TABLE attendance_reviews (
  id          uuid PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants (id),
  event_id    uuid NOT NULL,
  reviewer_id uuid NOT NULL,
  outcome     text NOT NULL CHECK (outcome IN ('approved', 'rejected')),
  note        text CHECK (length(note) <= 500),
  created_at  timestamptz NOT NULL DEFAULT now(),
  -- Rejecting is a correction, so it needs a reason (spec §8).
  CHECK (outcome = 'approved' OR length(trim(coalesce(note, ''))) >= 3),
  FOREIGN KEY (tenant_id, event_id) REFERENCES attendance_events (tenant_id, id),
  FOREIGN KEY (tenant_id, reviewer_id) REFERENCES users (tenant_id, id)
);
--> statement-breakpoint
CREATE INDEX attendance_reviews_event_idx ON attendance_reviews (tenant_id, event_id, created_at DESC);
--> statement-breakpoint
CALL app.enable_tenant_rls('attendance_reviews');
--> statement-breakpoint
CALL app.make_append_only('attendance_reviews');
--> statement-breakpoint

-- ── attendance_overrides: a manager sets or clears a clock-in/out time (append-only) ──────────────
-- Reports show the original event time AND the corrected one. The latest row per side wins.
CREATE TABLE attendance_overrides (
  id             uuid PRIMARY KEY,
  tenant_id      uuid NOT NULL REFERENCES tenants (id),
  assignment_id  uuid NOT NULL,
  guard_id       uuid NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('set_in', 'set_out', 'clear_in', 'clear_out')),
  corrected_time timestamptz,
  reason         text NOT NULL CHECK (length(trim(reason)) BETWEEN 3 AND 500),
  created_by     uuid NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind IN ('set_in', 'set_out')) = (corrected_time IS NOT NULL)),
  FOREIGN KEY (tenant_id, assignment_id) REFERENCES shift_assignments (tenant_id, id),
  FOREIGN KEY (tenant_id, guard_id) REFERENCES users (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES users (tenant_id, id)
);
--> statement-breakpoint
CREATE INDEX attendance_overrides_assignment_idx ON attendance_overrides (tenant_id, assignment_id, created_at DESC);
--> statement-breakpoint
CALL app.enable_tenant_rls('attendance_overrides');
--> statement-breakpoint
CALL app.make_append_only('attendance_overrides');
--> statement-breakpoint

-- ── device integrity (spec §9.3; Play Integrity verdicts checked on the server) ────────────────────
ALTER TABLE devices ADD COLUMN attestation_checked_at timestamptz;
--> statement-breakpoint
-- What the verdict said (labels only — never the raw token). For support and audits.
ALTER TABLE devices ADD COLUMN attestation_detail jsonb;
--> statement-breakpoint
-- One-time challenge for the next integrity check (hash only; valid 10 minutes).
ALTER TABLE devices ADD COLUMN integrity_nonce_hash text;
--> statement-breakpoint
ALTER TABLE devices ADD COLUMN integrity_nonce_expires_at timestamptz;
--> statement-breakpoint

-- ── registered face photo (spec §9.4; DECISIONS D-041) ─────────────────────────────────────────────
-- reference_photo_key (Phase 1 column) = the confirmed photo; pending_* waits for a manager.
ALTER TABLE users ADD COLUMN pending_reference_photo_key text;
--> statement-breakpoint
ALTER TABLE users ADD COLUMN reference_photo_status text NOT NULL DEFAULT 'none'
  CHECK (reference_photo_status IN ('none', 'pending', 'approved', 'rejected'));
--> statement-breakpoint
ALTER TABLE users ADD COLUMN reference_photo_updated_at timestamptz;
--> statement-breakpoint
CREATE INDEX users_reference_photo_pending_idx ON users (tenant_id, reference_photo_updated_at)
  WHERE reference_photo_status = 'pending';
