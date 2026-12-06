-- Phase 7 · Alerts, escalations, notifications (spec §14).
-- Every tenant table: tenant_id NOT NULL, indexes lead with tenant_id (except the scheduler's
-- cross-tenant "what is due" indexes, read only by the worker's platform role), app.enable_tenant_rls().

-- ── alerts: status, ladder progress, the new kinds ─────────────────────────────────────────────────
ALTER TABLE alerts DROP CONSTRAINT alerts_kind_check;
--> statement-breakpoint
ALTER TABLE alerts ADD CONSTRAINT alerts_kind_check
  CHECK (kind IN ('late', 'absent', 'sos', 'wellness_missed', 'left_site', 'tracking_lost',
                  'presence_missed', 'patrol_missed', 'patrol_issue', 'fake_gps'));
--> statement-breakpoint
ALTER TABLE alerts
  ADD COLUMN status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved')),
  ADD COLUMN acknowledged_at timestamptz,
  ADD COLUMN acknowledged_by uuid,
  -- The next ladder step to run (0 = the first), how often the last step repeated, and when it's due.
  -- New alerts are due at once (the default), so every place that raises an alert gets a ladder.
  ADD COLUMN step            smallint NOT NULL DEFAULT 0,
  ADD COLUMN repeats         smallint NOT NULL DEFAULT 0,
  ADD COLUMN next_step_at    timestamptz DEFAULT now(),
  ADD COLUMN timeline        jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN resolve_note    text CHECK (length(resolve_note) <= 500),
  ADD COLUMN updated_at      timestamptz NOT NULL DEFAULT now();
--> statement-breakpoint
UPDATE alerts SET status = 'resolved' WHERE resolved_at IS NOT NULL;
--> statement-breakpoint
-- Alerts from before Phase 7 were already on screen: don't start messaging people about them now.
UPDATE alerts SET next_step_at = NULL;
--> statement-breakpoint
CALL app.track_updated_at('alerts');
--> statement-breakpoint
-- The minute scheduler: "which alerts have a step due". Like every index it leads with tenant_id;
-- the partial WHERE keeps it tiny (only open alerts with a next step), so the cross-company scan is cheap.
CREATE INDEX alerts_due_idx ON alerts (tenant_id, next_step_at) WHERE next_step_at IS NOT NULL;
--> statement-breakpoint
CREATE INDEX alerts_status_idx ON alerts (tenant_id, status, created_at DESC);
--> statement-breakpoint
-- Late and absent happen at most once per shift: the database enforces "exactly once".
CREATE UNIQUE INDEX alerts_once_per_shift ON alerts (tenant_id, assignment_id, kind)
  WHERE kind IN ('late', 'absent');
--> statement-breakpoint

-- ── shifts not clocked in yet: the scheduler's late / absent search (platform role only) ───────────
CREATE INDEX shift_assignments_unstarted_idx ON shift_assignments (tenant_id, start_at)
  WHERE status IN ('scheduled', 'confirmed');
--> statement-breakpoint

-- ── wellness checks: when the guard last said "I'm safe" (or clocked in) ──────────────────────────
ALTER TABLE shift_presence ADD COLUMN wellness_last_at timestamptz;
--> statement-breakpoint

-- ── people's notification choices; guard app push; the company's message allowance ────────────────
ALTER TABLE users
  ADD COLUMN notify_channels    text[] NOT NULL DEFAULT '{whatsapp,sms,email}'
    CHECK (notify_channels <@ ARRAY['whatsapp', 'sms', 'email']::text[]),
  -- WhatsApp needs the person's recorded "yes" before a business may message them.
  ADD COLUMN whatsapp_opt_in_at timestamptz;
--> statement-breakpoint
ALTER TABLE devices
  ADD COLUMN push_token    text CHECK (length(push_token) <= 200),
  ADD COLUMN push_token_at timestamptz;
--> statement-breakpoint
-- WhatsApp + SMS messages a month (spec §14 cost control; Phase 9 plans will set it). DECISIONS D-079.
ALTER TABLE tenants ADD COLUMN message_quota_monthly integer NOT NULL DEFAULT 1000
  CHECK (message_quota_monthly >= 0);
--> statement-breakpoint

-- ── notifications_log: every message, for metering, de-duplication and the alert timeline ─────────
CREATE TABLE notifications_log (
  id          uuid PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants (id),
  user_id     uuid,
  alert_id    uuid,
  step        smallint,
  channel     text NOT NULL CHECK (channel IN ('push', 'webpush', 'whatsapp', 'sms', 'email')),
  -- alert kind, "digest", a guard push kind, "quota_warning", "test"…
  template    text NOT NULL CHECK (length(template) <= 40),
  -- One person, one channel, one step of one alert (or one system message): told once.
  dedup_key   text NOT NULL CHECK (length(dedup_key) <= 200),
  -- Rows sent together as one summary message share this id.
  digest_id   uuid,
  status      text NOT NULL DEFAULT 'queued'
                CHECK (status IN ('queued', 'sent', 'delivered', 'read', 'failed', 'skipped')),
  skip_reason text CHECK (length(skip_reason) <= 40),
  provider_id text CHECK (length(provider_id) <= 200),
  -- Last digits only (privacy): "…3456" or "s…@example.com".
  to_masked   text CHECK (length(to_masked) <= 80),
  error       text CHECK (length(error) <= 500),
  -- WhatsApp / SMS: counted against the monthly allowance.
  billable    boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  sent_at     timestamptz,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, dedup_key),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id)
);
--> statement-breakpoint
CREATE INDEX notifications_log_billable_idx ON notifications_log (tenant_id, created_at) WHERE billable;
--> statement-breakpoint
CREATE INDEX notifications_log_alert_idx ON notifications_log (tenant_id, alert_id) WHERE alert_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX notifications_log_queued_idx ON notifications_log (tenant_id, created_at) WHERE status = 'queued';
--> statement-breakpoint
CALL app.enable_tenant_rls('notifications_log');
--> statement-breakpoint
CALL app.track_updated_at('notifications_log');
--> statement-breakpoint

-- ── browser alerts (Web Push) for the admin website ──────────────────────────────────────────────
CREATE TABLE web_push_subscriptions (
  id           uuid PRIMARY KEY,
  tenant_id    uuid NOT NULL REFERENCES tenants (id),
  user_id      uuid NOT NULL,
  endpoint     text NOT NULL CHECK (length(endpoint) <= 1000),
  p256dh       text NOT NULL CHECK (length(p256dh) <= 200),
  auth         text NOT NULL CHECK (length(auth) <= 100),
  user_agent   text CHECK (length(user_agent) <= 300),
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  UNIQUE (tenant_id, endpoint),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX web_push_subscriptions_user_idx ON web_push_subscriptions (tenant_id, user_id);
--> statement-breakpoint
CALL app.enable_tenant_rls('web_push_subscriptions');
