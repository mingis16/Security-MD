-- Phase 5: patrols (spec §10). One row per shift holds the whole patrol picture (patrol_status);
-- each tick is one small row in a Timescale hypertable (patrol_logs). Missed patrols are found by the
-- worker from a Redis sorted set, never by scanning tables. Same rules as before: tenant_id NOT NULL,
-- indexes lead with tenant_id, app.enable_tenant_rls(), children reference parents by (tenant_id, id).

-- ── patrol_status: one row per shift assignment, created at clock-in ──────────────────────────────
CREATE TABLE patrol_status (
  assignment_id   uuid PRIMARY KEY,
  tenant_id       uuid NOT NULL REFERENCES tenants (id),
  guard_id        uuid NOT NULL,
  site_id         uuid NOT NULL,
  post_id         uuid,
  -- The scheduled shift (slots are counted from the plan, spec §10.2).
  start_at        timestamptz NOT NULL,
  end_at          timestamptz NOT NULL,
  -- Settings in force, copied at clock-in: a mid-shift change applies from the next shift (§10.1).
  interval_min    smallint NOT NULL CHECK (interval_min BETWEEN 15 AND 120),
  early_min       smallint NOT NULL CHECK (early_min BETWEEN 0 AND 15),
  grace_min       smallint NOT NULL CHECK (grace_min BETWEEN 0 AND 30),
  mode            text NOT NULL CHECK (mode IN ('tick', 'checkpoints')),
  note_rule       text NOT NULL CHECK (note_rule IN ('optional', 'required_on_issue')),
  alert_after     smallint NOT NULL CHECK (alert_after BETWEEN 1 AND 5),
  -- Metres for the low-movement check; NULL = off.
  low_movement_m  smallint CHECK (low_movement_m BETWEEN 10 AND 500),
  photo_notes     boolean NOT NULL DEFAULT false,
  voice_notes     boolean NOT NULL DEFAULT false,
  slot_count      smallint NOT NULL CHECK (slot_count BETWEEN 0 AND 128),
  -- Slots that count: from the first due after clock-in to the last due before clock-out (D-052).
  first_slot      smallint NOT NULL DEFAULT 1,
  last_slot       smallint NOT NULL DEFAULT 0,
  expected_count  smallint NOT NULL DEFAULT 0,
  completed_count smallint NOT NULL DEFAULT 0,
  on_time_count   smallint NOT NULL DEFAULT 0,
  late_count      smallint NOT NULL DEFAULT 0,
  missed_count    smallint NOT NULL DEFAULT 0,
  -- Bit k−1 = slot k (128 bits: 24 h at 15-minute intervals).
  completed_slots bit(128) NOT NULL DEFAULT (repeat('0', 128))::bit(128),
  late_slots      bit(128) NOT NULL DEFAULT (repeat('0', 128))::bit(128),
  missed_slots    bit(128) NOT NULL DEFAULT (repeat('0', 128))::bit(128),
  last_patrol_at  timestamptz,
  last_point      geometry(Point, 4326),
  -- When the current slot becomes missed (the worker's next look); NULL = nothing left to watch.
  next_due_at     timestamptz,
  -- Longest missed-in-a-row already alerted, so each streak alerts once.
  alerted_streak  smallint NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, assignment_id),
  FOREIGN KEY (tenant_id, assignment_id) REFERENCES shift_assignments (tenant_id, id),
  CHECK (completed_count = on_time_count + late_count)
);
--> statement-breakpoint
CREATE INDEX patrol_status_tenant_start_idx ON patrol_status (tenant_id, start_at DESC);
--> statement-breakpoint
CREATE INDEX patrol_status_tenant_site_start_idx ON patrol_status (tenant_id, site_id, start_at DESC);
--> statement-breakpoint
CREATE INDEX patrol_status_tenant_guard_start_idx ON patrol_status (tenant_id, guard_id, start_at DESC);
--> statement-breakpoint
-- The worker rebuilds its Redis set from these on start (spec §10.5).
CREATE INDEX patrol_status_watch_idx ON patrol_status (tenant_id, next_due_at) WHERE next_due_at IS NOT NULL;
--> statement-breakpoint
CALL app.enable_tenant_rls('patrol_status');
--> statement-breakpoint
CALL app.track_updated_at('patrol_status');
--> statement-breakpoint

-- ── patrol_logs: one small row per tick (hypertable, append-only) ─────────────────────────────────
-- Refused ticks are kept too (evidence of ticking from outside the site); only accepted/flagged ones
-- set a bit on patrol_status.
CREATE TABLE patrol_logs (
  time              timestamptz NOT NULL,
  id                uuid NOT NULL,
  tenant_id         uuid NOT NULL REFERENCES tenants (id),
  assignment_id     uuid,
  guard_id          uuid NOT NULL,
  site_id           uuid,
  device_id         uuid,
  slot              smallint CHECK (slot BETWEEN 1 AND 128),
  status            text NOT NULL CHECK (status IN ('ON_TIME', 'LATE', 'REFUSED')),
  decision          text NOT NULL CHECK (decision IN ('accepted', 'flagged', 'rejected')),
  point             geometry(Point, 4326),
  accuracy_m        real,
  distance_m        real,
  time_source       text NOT NULL,
  received_at       timestamptz NOT NULL,
  verification_score smallint NOT NULL,
  reasons           jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- Quick-report chips as a bitmask (2 bytes), order = PATROL_ISSUES in @guardops/shared.
  issue_codes       smallint NOT NULL DEFAULT 0,
  comment           text CHECK (length(comment) <= 280),
  photo_key         text,
  voice_key         text,
  voice_seconds     real,
  -- Checkpoint mode: the checkpoint ids scanned this round.
  checkpoint_ids    uuid[],
  -- The exact signed bytes, for disputes.
  payload           text NOT NULL,
  signature         text NOT NULL,
  PRIMARY KEY (tenant_id, id, time)
);
--> statement-breakpoint
-- No default time-only index: every index leads with tenant_id (isolation suite rule).
SELECT create_hypertable('patrol_logs', by_range('time', INTERVAL '7 days'), create_default_indexes => false);
--> statement-breakpoint
CREATE INDEX patrol_logs_shift_idx ON patrol_logs (tenant_id, assignment_id, time DESC);
--> statement-breakpoint
-- "Issues reported" feed.
CREATE INDEX patrol_logs_issues_idx ON patrol_logs (tenant_id, time DESC) WHERE issue_codes <> 0;
--> statement-breakpoint
CALL app.enable_tenant_rls('patrol_logs');
--> statement-breakpoint
CALL app.make_append_only('patrol_logs');
--> statement-breakpoint
-- Kept 12 months (per-plan retention: Phase 9). NOT compressed: Timescale refuses compression on tables
-- with row-level security, and tenant isolation comes first (D-056; revisit in the Phase 10 load test).
SELECT add_retention_policy('patrol_logs', INTERVAL '12 months');
--> statement-breakpoint

-- ── alerts: things a supervisor must see (Phase 5 writes patrol ones; Phase 7 adds the ladder) ─────
CREATE TABLE alerts (
  id            uuid PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants (id),
  kind          text NOT NULL CHECK (kind IN ('patrol_missed', 'patrol_issue')),
  priority      text NOT NULL CHECK (priority IN ('high', 'low')),
  site_id       uuid,
  guard_id      uuid,
  assignment_id uuid,
  data          jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  resolved_at   timestamptz,
  resolved_by   uuid,
  UNIQUE (tenant_id, id)
);
--> statement-breakpoint
CREATE INDEX alerts_open_idx ON alerts (tenant_id, created_at DESC) WHERE resolved_at IS NULL;
--> statement-breakpoint
CALL app.enable_tenant_rls('alerts');
