-- Phase 6: live tracking & operations (spec §9.7, §12.2, §15). Points from the phone go API → Redis
-- Stream → worker, which bulk-inserts them into location_pings and keeps one summary row per shift
-- (shift_presence), so the live map and pages never scan points. Same rules as before: tenant_id NOT
-- NULL, indexes lead with tenant_id, app.enable_tenant_rls(), children reference parents by (tenant_id, id).

-- ── consent to location sharing during shifts (spec §16: versioned consent) ──────────────────────
ALTER TABLE users ADD COLUMN tracking_consent_at timestamptz;
--> statement-breakpoint
ALTER TABLE users ADD COLUMN tracking_consent_version smallint;
--> statement-breakpoint

-- ── location_pings: one row per kept fix, only during shifts (hypertable, append-only) ───────────
CREATE TABLE location_pings (
  time          timestamptz NOT NULL,
  tenant_id     uuid NOT NULL REFERENCES tenants (id),
  guard_id      uuid NOT NULL,
  assignment_id uuid NOT NULL,
  -- The phone's batch id + position in it: makes re-delivery from the stream harmless.
  batch_id      uuid NOT NULL,
  seq           smallint NOT NULL CHECK (seq BETWEEN 0 AND 99),
  point         geometry(Point, 4326) NOT NULL,
  accuracy_m    real NOT NULL CHECK (accuracy_m >= 0),
  speed         real CHECK (speed >= 0),
  battery_pct   smallint CHECK (battery_pct BETWEEN 0 AND 100),
  is_mock       boolean NOT NULL DEFAULT false,
  received_at   timestamptz NOT NULL
);
--> statement-breakpoint
SELECT create_hypertable('location_pings', by_range('time', INTERVAL '1 day'), create_default_indexes => false);
--> statement-breakpoint
-- Route of one shift (ordered by time) + duplicate guard in one index.
CREATE UNIQUE INDEX location_pings_shift_idx ON location_pings (tenant_id, assignment_id, time, batch_id, seq);
--> statement-breakpoint
CREATE INDEX location_pings_guard_idx ON location_pings (tenant_id, guard_id, time DESC);
--> statement-breakpoint
CALL app.enable_tenant_rls('location_pings');
--> statement-breakpoint
CALL app.make_append_only('location_pings');
--> statement-breakpoint
-- Kept 90 days (spec §8 default; per-plan retention in Phase 9). NOT compressed: Timescale refuses
-- compression on tables with row-level security, and isolation comes first (D-056, D-063).
SELECT add_retention_policy('location_pings', INTERVAL '90 days');
--> statement-breakpoint

-- ── shift_presence: one row per shift, made at clock-in (the live picture) ───────────────────────
CREATE TABLE shift_presence (
  assignment_id     uuid PRIMARY KEY,
  tenant_id         uuid NOT NULL REFERENCES tenants (id),
  guard_id          uuid NOT NULL,
  site_id           uuid NOT NULL,
  start_at          timestamptz NOT NULL,
  end_at            timestamptz NOT NULL,
  clocked_in_at     timestamptz NOT NULL,
  clocked_out_at    timestamptz,
  -- Settings in force, copied at clock-in (a change applies from the next shift).
  grace_min         smallint NOT NULL CHECK (grace_min BETWEEN 1 AND 60),
  lost_min          smallint NOT NULL CHECK (lost_min BETWEEN 5 AND 60),
  buffer_m          smallint NOT NULL CHECK (buffer_m BETWEEN 0 AND 300),
  upload_s          smallint NOT NULL CHECK (upload_s BETWEEN 60 AND 300),
  -- The state machine in @guardops/shared (applyPoints / applyClock).
  zone              text NOT NULL DEFAULT 'unknown' CHECK (zone IN ('unknown', 'inside', 'outside', 'left')),
  outside_since     timestamptz,
  tracking          text NOT NULL DEFAULT 'ok' CHECK (tracking IN ('ok', 'lost')),
  last_ping_at      timestamptz,
  last_point        geometry(Point, 4326),
  last_accuracy_m   real,
  last_battery      smallint,
  last_speed        real,
  -- Points a fake-GPS app produced (kept as evidence, never move the live picture).
  mock_points       integer NOT NULL DEFAULT 0,
  -- Open alerts closed automatically when the guard comes back / the phone is heard again.
  left_alert_id     uuid,
  lost_alert_id     uuid,
  -- Random presence checks (spec §9.7): the planned times, and the one waiting for an answer.
  presence_plan     timestamptz[] NOT NULL DEFAULT '{}',
  answer_min        smallint NOT NULL DEFAULT 3 CHECK (answer_min BETWEEN 2 AND 10),
  presence_check_id uuid,
  presence_requested_at timestamptz,
  presence_due_by   timestamptz,
  presence_answered smallint NOT NULL DEFAULT 0,
  presence_missed   smallint NOT NULL DEFAULT 0,
  -- When the worker must look next (grace end, silence limit, presence check); NULL = nothing to watch.
  next_check_at     timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, assignment_id),
  FOREIGN KEY (tenant_id, assignment_id) REFERENCES shift_assignments (tenant_id, id),
  CHECK ((zone IN ('outside', 'left')) = (outside_since IS NOT NULL))
);
--> statement-breakpoint
-- Who is on duty now (live map first load, Today, Home numbers).
CREATE INDEX shift_presence_open_idx ON shift_presence (tenant_id, site_id) WHERE clocked_out_at IS NULL;
--> statement-breakpoint
CREATE INDEX shift_presence_tenant_start_idx ON shift_presence (tenant_id, start_at DESC);
--> statement-breakpoint
-- The worker rebuilds its Redis set from these on start (same as patrols).
CREATE INDEX shift_presence_watch_idx ON shift_presence (tenant_id, next_check_at) WHERE next_check_at IS NOT NULL;
--> statement-breakpoint
CALL app.enable_tenant_rls('shift_presence');
--> statement-breakpoint
CALL app.track_updated_at('shift_presence');
--> statement-breakpoint

-- ── presence_events: what the server worked out from the points (append-only) ────────────────────
-- Kept apart from attendance_events, whose rows are signed by the phone (D-064).
CREATE TABLE presence_events (
  id            uuid PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants (id),
  assignment_id uuid NOT NULL,
  guard_id      uuid NOT NULL,
  site_id       uuid NOT NULL,
  type          text NOT NULL CHECK (type IN ('ZONE_EXIT', 'ZONE_RETURN', 'TRACKING_LOST', 'TRACKING_RESUMED',
                                              'PRESENCE_REQUESTED', 'PRESENCE_ANSWERED', 'PRESENCE_MISSED')),
  at            timestamptz NOT NULL,
  point         geometry(Point, 4326),
  data          jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, assignment_id) REFERENCES shift_assignments (tenant_id, id)
);
--> statement-breakpoint
CREATE INDEX presence_events_shift_idx ON presence_events (tenant_id, assignment_id, at);
--> statement-breakpoint
CREATE INDEX presence_events_time_idx ON presence_events (tenant_id, at DESC);
--> statement-breakpoint
CALL app.enable_tenant_rls('presence_events');
--> statement-breakpoint
CALL app.make_append_only('presence_events');
--> statement-breakpoint

-- ── alerts: the live-tracking kinds (Phase 7 adds the ladder) ─────────────────────────────────────
ALTER TABLE alerts DROP CONSTRAINT alerts_kind_check;
--> statement-breakpoint
ALTER TABLE alerts ADD CONSTRAINT alerts_kind_check
  CHECK (kind IN ('patrol_missed', 'patrol_issue', 'left_site', 'tracking_lost', 'presence_missed'));
--> statement-breakpoint
-- An alert closed by the system (guard came back) has no person: resolved_by stays NULL, data says why.
CREATE INDEX alerts_shift_idx ON alerts (tenant_id, assignment_id) WHERE assignment_id IS NOT NULL;
