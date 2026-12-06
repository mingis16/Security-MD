-- Phase 8: pay engine, payslips, reports, client portal (spec §11, §12.3). DECISIONS D-086 …
-- Money is bigint minor units + currency. Pay maths lives in packages/shared/src/payroll (calculatePay).

-- ── people: payout details (payout sheet), client contacts for the portal ─────────────────────────
ALTER TABLE users
  ADD COLUMN payout_method   text CHECK (payout_method IN ('mobile_money', 'bank', 'cash')),
  -- e.g. "Orange Money", "Afrimoney", "Sierra Leone Commercial Bank"
  ADD COLUMN payout_provider text CHECK (length(payout_provider) <= 80),
  ADD COLUMN payout_account  text CHECK (length(payout_account) <= 60),
  -- CLIENT_VIEWER: the client they belong to; they see that client's sites (portal, D-093).
  ADD COLUMN client_id       uuid,
  ADD CONSTRAINT users_client_fk FOREIGN KEY (tenant_id, client_id) REFERENCES clients (tenant_id, id);
--> statement-breakpoint
CREATE INDEX users_client_idx ON users (tenant_id, client_id) WHERE client_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE invitations
  ADD COLUMN client_id uuid,
  ADD CONSTRAINT invitations_client_fk FOREIGN KEY (tenant_id, client_id) REFERENCES clients (tenant_id, id);
--> statement-breakpoint

-- ── leave (marked by the office, D-088) ──────────────────────────────────────────────────────────
CREATE TABLE leave_entries (
  id           uuid PRIMARY KEY,
  tenant_id    uuid NOT NULL REFERENCES tenants (id),
  user_id      uuid NOT NULL,
  start_date   date NOT NULL,
  end_date     date NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('annual', 'sick', 'family', 'unpaid', 'other')),
  paid         boolean NOT NULL,
  reason       text CHECK (length(reason) <= 500),
  created_by   uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  cancelled_at timestamptz,
  cancelled_by uuid,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (end_date >= start_date AND end_date - start_date <= 366),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id)
);
--> statement-breakpoint
CREATE INDEX leave_entries_user_idx ON leave_entries (tenant_id, user_id, start_date) WHERE cancelled_at IS NULL;
--> statement-breakpoint
CALL app.enable_tenant_rls('leave_entries');
--> statement-breakpoint
CALL app.track_updated_at('leave_entries');
--> statement-breakpoint

-- ── public holidays (one calendar per company) ───────────────────────────────────────────────────
CREATE TABLE public_holidays (
  id         uuid PRIMARY KEY,
  tenant_id  uuid NOT NULL REFERENCES tenants (id),
  date       date NOT NULL,
  name       text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, date)
);
--> statement-breakpoint
CALL app.enable_tenant_rls('public_holidays');
--> statement-breakpoint

-- ── manual pay lines: advances, loans, uniform, bonuses… and automatic corrections (D-090) ─────────
CREATE TABLE pay_adjustments (
  id            uuid PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants (id),
  user_id       uuid NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('advance', 'loan', 'uniform', 'other_deduction', 'bonus', 'allowance', 'correction')),
  direction     text NOT NULL CHECK (direction IN ('add', 'deduct')),
  total_minor   bigint NOT NULL CHECK (total_minor > 0),
  currency      char(3) NOT NULL,
  instalments   smallint NOT NULL DEFAULT 1 CHECK (instalments BETWEEN 1 AND 24),
  -- First month, YYYY-MM.
  start_period  char(7) NOT NULL CHECK (start_period ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  description   text NOT NULL CHECK (length(description) BETWEEN 1 AND 300),
  -- kind = correction: the locked month this fixes.
  source_period char(7) CHECK (source_period ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  created_by    uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  cancelled_at  timestamptz,
  cancelled_by  uuid,
  cancel_reason text CHECK (length(cancel_reason) <= 300),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'correction') = (source_period IS NOT NULL)),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id)
);
--> statement-breakpoint
CREATE INDEX pay_adjustments_user_idx ON pay_adjustments (tenant_id, user_id, start_period) WHERE cancelled_at IS NULL;
--> statement-breakpoint
-- One open correction per person, locked month and target month (updated as later fixes arrive).
CREATE UNIQUE INDEX pay_adjustments_correction_key
  ON pay_adjustments (tenant_id, user_id, source_period, start_period) WHERE kind = 'correction' AND cancelled_at IS NULL;
--> statement-breakpoint
CALL app.enable_tenant_rls('pay_adjustments');
--> statement-breakpoint
CALL app.track_updated_at('pay_adjustments');
--> statement-breakpoint

-- ── waived deductions (kept as corrections; the original line stays, at 0 — §11.3) ───────────────
CREATE TABLE pay_waivers (
  id            uuid PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants (id),
  assignment_id uuid NOT NULL,
  user_id       uuid NOT NULL,
  rule          text NOT NULL CHECK (rule IN ('absent', 'late', 'left_early', 'missed_patrols')),
  reason        text NOT NULL CHECK (length(reason) BETWEEN 3 AND 500),
  created_by    uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  revoked_at    timestamptz,
  revoked_by    uuid,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX pay_waivers_active_key ON pay_waivers (tenant_id, assignment_id, rule) WHERE revoked_at IS NULL;
--> statement-breakpoint
CALL app.enable_tenant_rls('pay_waivers');
--> statement-breakpoint
CALL app.track_updated_at('pay_waivers');
--> statement-breakpoint

-- ── pay periods (monthly; open → locked, D-089) ──────────────────────────────────────────────────
CREATE TABLE pay_periods (
  id             uuid PRIMARY KEY,
  tenant_id      uuid NOT NULL REFERENCES tenants (id),
  year           smallint NOT NULL CHECK (year BETWEEN 2000 AND 2200),
  month          smallint NOT NULL CHECK (month BETWEEN 1 AND 12),
  status         text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'locked')),
  currency       char(3) NOT NULL,
  -- At lock: staff count and money totals; the reconciliation that was shown.
  totals         jsonb,
  reconciliation jsonb,
  locked_at      timestamptz,
  locked_by      uuid,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, year, month),
  UNIQUE (tenant_id, id),
  CHECK ((status = 'locked') = (locked_at IS NOT NULL))
);
--> statement-breakpoint
CALL app.enable_tenant_rls('pay_periods');
--> statement-breakpoint
CALL app.track_updated_at('pay_periods');
--> statement-breakpoint

-- ── running totals: one row per guard and month, read by the Pay page and My Pay (§11.4) ─────────
CREATE TABLE pay_running_totals (
  tenant_id           uuid NOT NULL REFERENCES tenants (id),
  user_id             uuid NOT NULL,
  year                smallint NOT NULL,
  month               smallint NOT NULL,
  currency            char(3) NOT NULL,
  -- false = could not be worked out (e.g. no salary): see problem.
  ok                  boolean NOT NULL DEFAULT true,
  problem             text CHECK (length(problem) <= 40),
  base_minor          bigint NOT NULL DEFAULT 0,
  added_minor         bigint NOT NULL DEFAULT 0,
  taken_off_minor     bigint NOT NULL DEFAULT 0,
  gross_minor         bigint NOT NULL DEFAULT 0,
  net_minor           bigint NOT NULL DEFAULT 0,
  daily_wage_minor    bigint NOT NULL DEFAULT 0,
  salary_minor        bigint NOT NULL DEFAULT 0,
  days_worked         smallint NOT NULL DEFAULT 0,
  absent_days         smallint NOT NULL DEFAULT 0,
  leave_days          smallint NOT NULL DEFAULT 0,
  late_minutes        integer NOT NULL DEFAULT 0,
  early_leave_minutes integer NOT NULL DEFAULT 0,
  missed_patrols      integer NOT NULL DEFAULT 0,
  extra_shifts        smallint NOT NULL DEFAULT 0,
  pending_shifts      smallint NOT NULL DEFAULT 0,
  capped              boolean NOT NULL DEFAULT false,
  warn                boolean NOT NULL DEFAULT false,
  estimate            boolean NOT NULL DEFAULT true,
  -- The month's lines (kept small: tens of lines), for the calendar and My Pay without recomputing.
  lines               jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, year, month),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id)
);
--> statement-breakpoint
CREATE INDEX pay_running_totals_period_idx ON pay_running_totals (tenant_id, year, month);
--> statement-breakpoint
CALL app.enable_tenant_rls('pay_running_totals');
--> statement-breakpoint

-- ── the outbox: "this guard's month needs working out again" (filled by triggers below) ──────────
CREATE TABLE pay_dirty (
  tenant_id uuid NOT NULL REFERENCES tenants (id),
  user_id   uuid NOT NULL,
  year      smallint NOT NULL,
  month     smallint NOT NULL,
  queued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, user_id, year, month)
);
--> statement-breakpoint
CREATE INDEX pay_dirty_queued_idx ON pay_dirty (tenant_id, queued_at);
--> statement-breakpoint
CALL app.enable_tenant_rls('pay_dirty');
--> statement-breakpoint

-- ── closed months: the lines and payslips (written once, at lock) ────────────────────────────────
CREATE TABLE payslips (
  id              uuid PRIMARY KEY,
  tenant_id       uuid NOT NULL REFERENCES tenants (id),
  period_id       uuid NOT NULL,
  user_id         uuid NOT NULL,
  currency        char(3) NOT NULL,
  base_minor      bigint NOT NULL,
  added_minor     bigint NOT NULL,
  taken_off_minor bigint NOT NULL,
  gross_minor     bigint NOT NULL,
  net_minor       bigint NOT NULL,
  -- Snapshots so a later settings change never changes a past month (§11.2).
  summary         jsonb NOT NULL,
  daily_wages     jsonb NOT NULL,
  rules           jsonb NOT NULL,
  -- Name, badge, site and payout details as they were.
  staff           jsonb NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, period_id, user_id),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, period_id) REFERENCES pay_periods (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id)
);
--> statement-breakpoint
CREATE INDEX payslips_user_idx ON payslips (tenant_id, user_id, created_at DESC);
--> statement-breakpoint
CALL app.enable_tenant_rls('payslips');
--> statement-breakpoint
CALL app.make_append_only('payslips');
--> statement-breakpoint
CREATE TABLE payroll_lines (
  id            uuid PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants (id),
  period_id     uuid NOT NULL,
  payslip_id    uuid NOT NULL,
  user_id       uuid NOT NULL,
  code          text NOT NULL CHECK (length(code) <= 30),
  amount_minor  bigint NOT NULL,
  quantity      integer NOT NULL,
  line_date     date,
  assignment_id uuid,
  adjustment_id uuid,
  detail        jsonb NOT NULL DEFAULT '{}'::jsonb,
  waived        jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, payslip_id) REFERENCES payslips (tenant_id, id)
);
--> statement-breakpoint
CREATE INDEX payroll_lines_payslip_idx ON payroll_lines (tenant_id, payslip_id);
--> statement-breakpoint
CREATE INDEX payroll_lines_period_idx ON payroll_lines (tenant_id, period_id, user_id);
--> statement-breakpoint
CALL app.enable_tenant_rls('payroll_lines');
--> statement-breakpoint
CALL app.make_append_only('payroll_lines');
--> statement-breakpoint

-- ── "Ask about my pay" (guard app → payroll) ─────────────────────────────────────────────────────
CREATE TABLE pay_questions (
  id          uuid PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants (id),
  user_id     uuid NOT NULL,
  period      char(7) NOT NULL CHECK (period ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  message     text NOT NULL CHECK (length(message) BETWEEN 1 AND 1000),
  created_at  timestamptz NOT NULL DEFAULT now(),
  answered_at timestamptz,
  answered_by uuid,
  answer      text CHECK (length(answer) <= 1000),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, id)
);
--> statement-breakpoint
CREATE INDEX pay_questions_open_idx ON pay_questions (tenant_id, created_at DESC) WHERE answered_at IS NULL;
--> statement-breakpoint
CREATE INDEX pay_questions_user_idx ON pay_questions (tenant_id, user_id, created_at DESC);
--> statement-breakpoint
CALL app.enable_tenant_rls('pay_questions');
--> statement-breakpoint
CALL app.track_updated_at('pay_questions');
--> statement-breakpoint

-- ── triggers: anything that changes pay marks the guard's month (the outbox, §11.4, D-089) ─────────
-- The month is the company's local month of the shift start.
CREATE OR REPLACE FUNCTION app.pay_mark_month(t uuid, u uuid, y int, m int) RETURNS void
  LANGUAGE sql
  AS $$
    INSERT INTO pay_dirty (tenant_id, user_id, year, month) VALUES (t, u, y, m)
    ON CONFLICT (tenant_id, user_id, year, month) DO UPDATE SET queued_at = clock_timestamp()
  $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.pay_mark_at(t uuid, u uuid, at timestamptz) RETURNS void
  LANGUAGE sql
  AS $$
    SELECT app.pay_mark_month(t, u, extract(year FROM l)::int, extract(month FROM l)::int)
    FROM (SELECT at AT TIME ZONE coalesce((SELECT timezone FROM tenants WHERE id = t), 'UTC') AS l) x
    WHERE at IS NOT NULL AND u IS NOT NULL
  $$;
--> statement-breakpoint
-- Every month from `d` to this month (company time), at most 24.
CREATE OR REPLACE FUNCTION app.pay_mark_since(t uuid, u uuid, d date) RETURNS void
  LANGUAGE sql
  AS $$
    SELECT app.pay_mark_month(t, u, extract(year FROM g)::int, extract(month FROM g)::int)
    FROM generate_series(
      date_trunc('month', greatest(d, (now() - interval '24 months')::date)),
      date_trunc('month', (now() AT TIME ZONE coalesce((SELECT timezone FROM tenants WHERE id = t), 'UTC'))),
      interval '1 month') g
  $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.pay_on_assignment() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
  BEGIN
    IF TG_OP IN ('UPDATE', 'DELETE') THEN
      PERFORM app.pay_mark_at(OLD.tenant_id, OLD.guard_id, OLD.start_at);
    END IF;
    IF TG_OP IN ('INSERT', 'UPDATE') THEN
      PERFORM app.pay_mark_at(NEW.tenant_id, NEW.guard_id, NEW.start_at);
    END IF;
    RETURN NULL;
  END $$;
--> statement-breakpoint
CREATE TRIGGER pay_dirty_assignment
  AFTER INSERT OR DELETE OR UPDATE OF status, late_minutes, early_leave_minutes, start_at, end_at, guard_id, is_secondary
  ON shift_assignments FOR EACH ROW EXECUTE FUNCTION app.pay_on_assignment();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.pay_on_patrol() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
  BEGIN
    IF NEW.missed_count IS DISTINCT FROM OLD.missed_count THEN
      PERFORM app.pay_mark_at(NEW.tenant_id, NEW.guard_id, NEW.start_at);
    END IF;
    RETURN NULL;
  END $$;
--> statement-breakpoint
CREATE TRIGGER pay_dirty_patrol AFTER UPDATE OF missed_count ON patrol_status
  FOR EACH ROW EXECUTE FUNCTION app.pay_on_patrol();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.pay_on_compensation() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
  BEGIN
    PERFORM app.pay_mark_since(NEW.tenant_id, NEW.user_id, NEW.effective_from);
    RETURN NULL;
  END $$;
--> statement-breakpoint
CREATE TRIGGER pay_dirty_compensation AFTER INSERT ON staff_compensation
  FOR EACH ROW EXECUTE FUNCTION app.pay_on_compensation();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.pay_on_adjustment() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
  BEGIN
    PERFORM app.pay_mark_since(NEW.tenant_id, NEW.user_id, (NEW.start_period || '-01')::date);
    IF TG_OP = 'UPDATE' AND OLD.start_period <> NEW.start_period THEN
      PERFORM app.pay_mark_since(OLD.tenant_id, OLD.user_id, (OLD.start_period || '-01')::date);
    END IF;
    RETURN NULL;
  END $$;
--> statement-breakpoint
CREATE TRIGGER pay_dirty_adjustment AFTER INSERT OR UPDATE ON pay_adjustments
  FOR EACH ROW EXECUTE FUNCTION app.pay_on_adjustment();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.pay_on_waiver() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
  BEGIN
    PERFORM app.pay_mark_at(NEW.tenant_id, NEW.user_id,
      (SELECT start_at FROM shift_assignments WHERE id = NEW.assignment_id));
    RETURN NULL;
  END $$;
--> statement-breakpoint
CREATE TRIGGER pay_dirty_waiver AFTER INSERT OR UPDATE ON pay_waivers
  FOR EACH ROW EXECUTE FUNCTION app.pay_on_waiver();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.pay_on_leave() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
  BEGIN
    -- Leave also changes the shifts it covers (status on_leave), which marks those months; this
    -- catches a paid ↔ unpaid change on its own.
    PERFORM app.pay_mark_since(NEW.tenant_id, NEW.user_id, NEW.start_date);
    RETURN NULL;
  END $$;
--> statement-breakpoint
CREATE TRIGGER pay_dirty_leave AFTER INSERT OR UPDATE ON leave_entries
  FOR EACH ROW EXECUTE FUNCTION app.pay_on_leave();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.pay_on_holiday() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
  DECLARE r record;
  BEGIN
    IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
    PERFORM app.pay_mark_month(r.tenant_id, a.guard_id, extract(year FROM r.date)::int, extract(month FROM r.date)::int)
    FROM (SELECT DISTINCT guard_id FROM shift_assignments
           WHERE tenant_id = r.tenant_id
             AND start_at >= date_trunc('month', r.date) - interval '1 day'
             AND start_at < date_trunc('month', r.date) + interval '1 month 1 day') a;
    RETURN NULL;
  END $$;
--> statement-breakpoint
CREATE TRIGGER pay_dirty_holiday AFTER INSERT OR DELETE OR UPDATE ON public_holidays
  FOR EACH ROW EXECUTE FUNCTION app.pay_on_holiday();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION app.pay_on_employment() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
  BEGIN
    IF NEW.employment_start IS DISTINCT FROM OLD.employment_start
       OR NEW.employment_end IS DISTINCT FROM OLD.employment_end THEN
      PERFORM app.pay_mark_since(NEW.tenant_id, NEW.id,
        least(coalesce(OLD.employment_start, current_date), coalesce(NEW.employment_start, current_date),
              coalesce(OLD.employment_end, current_date), coalesce(NEW.employment_end, current_date)));
    END IF;
    RETURN NULL;
  END $$;
--> statement-breakpoint
CREATE TRIGGER pay_dirty_employment AFTER UPDATE OF employment_start, employment_end ON users
  FOR EACH ROW EXECUTE FUNCTION app.pay_on_employment();
--> statement-breakpoint
-- Pay rules changed: everyone booked this month is worked out again.
CREATE OR REPLACE FUNCTION app.pay_on_rules() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
  BEGIN
    IF NEW.settings -> 'pay' IS DISTINCT FROM OLD.settings -> 'pay' THEN
      PERFORM app.pay_mark_at(NEW.id, a.guard_id, now())
      FROM (SELECT DISTINCT guard_id FROM shift_assignments
             WHERE tenant_id = NEW.id AND start_at >= now() - interval '32 days') a;
    END IF;
    RETURN NULL;
  END $$;
--> statement-breakpoint
CREATE TRIGGER pay_dirty_rules AFTER UPDATE OF settings ON tenants
  FOR EACH ROW EXECUTE FUNCTION app.pay_on_rules();
