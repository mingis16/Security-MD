-- Phase 9: the SaaS business layer (spec §12.4): plans with feature switches and limits, a nightly
-- usage meter, manual invoices and payments, late-payment pauses, support "view as company".
-- DECISIONS D-098 … Money is bigint minor units + currency.

-- ── plans (platform-wide; companies may read them, only the platform changes them) ───────────────
CREATE TABLE plans (
  code         text PRIMARY KEY CHECK (code ~ '^[a-z][a-z0-9_-]{1,31}$'),
  name         text NOT NULL CHECK (length(name) BETWEEN 2 AND 60),
  description  text NOT NULL DEFAULT '' CHECK (length(description) <= 300),
  is_trial     boolean NOT NULL DEFAULT false,
  -- { "SLE": "5000", "NGN": "150000" }: price per active guard per month, minor units, per currency.
  prices       jsonb NOT NULL DEFAULT '{}'::jsonb,
  features     jsonb NOT NULL,
  limits       jsonb NOT NULL,
  archived_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CALL app.track_updated_at('plans');
--> statement-breakpoint
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON plans FROM guardops_app;
--> statement-breakpoint
-- Starting plans. Prices are placeholders the founder edits in the console (D-098).
INSERT INTO plans (code, name, description, is_trial, prices, features, limits) VALUES
  ('trial', 'Trial', 'Try everything for free. Not invoiced.', true, '{}',
   '{"clientPortal": true, "whatsapp": true, "sms": true, "patrolPhotoNotes": true, "patrolVoiceNotes": true, "faceMatch": false}',
   '{"maxGuards": 50, "messageQuotaMonthly": 200, "photoRetentionDaysMax": 90}'),
  ('standard', 'Standard', 'For most security companies.', false, '{"SLE": "5000"}',
   '{"clientPortal": true, "whatsapp": true, "sms": true, "patrolPhotoNotes": true, "patrolVoiceNotes": false, "faceMatch": false}',
   '{"maxGuards": 500, "messageQuotaMonthly": 1000, "photoRetentionDaysMax": 90}'),
  ('premium', 'Premium', 'Large companies: no guard limit, longer photo history.', false, '{"SLE": "8000"}',
   '{"clientPortal": true, "whatsapp": true, "sms": true, "patrolPhotoNotes": true, "patrolVoiceNotes": true, "faceMatch": false}',
   '{"maxGuards": null, "messageQuotaMonthly": 5000, "photoRetentionDaysMax": 365}');
--> statement-breakpoint

-- Key/value settings for the platform itself (who invoices, how to pay). Never visible to companies
-- except through the API (the payment instructions are shown on invoices).
CREATE TABLE platform_settings (
  key         text PRIMARY KEY CHECK (length(key) <= 60),
  value       jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CALL app.track_updated_at('platform_settings');
--> statement-breakpoint
REVOKE ALL ON platform_settings FROM guardops_app;
--> statement-breakpoint
INSERT INTO platform_settings (key, value) VALUES
  ('billing', '{"fromName": "GuardOps", "fromAddress": "", "paymentInstructions": "", "invoiceFooter": ""}');
--> statement-breakpoint

-- ── companies: plan, overrides, billing terms, why a pause happened ─────────────────────────────
-- Plan codes from before plans existed (e.g. the demo seed's 'demo'): trials stay on the trial plan,
-- everyone else moves to Standard.
UPDATE tenants SET plan_code = CASE WHEN status = 'trial' THEN 'trial' ELSE 'standard' END
 WHERE plan_code NOT IN (SELECT code FROM plans);
--> statement-breakpoint
ALTER TABLE tenants
  ADD COLUMN plan_overrides   jsonb NOT NULL DEFAULT '{"features": {}, "limits": {}}'::jsonb,
  -- Founder choice (D-100): set per company in the console; default due in 14 days, paused 7 later.
  ADD COLUMN invoice_due_days smallint NOT NULL DEFAULT 14 CHECK (invoice_due_days BETWEEN 1 AND 120),
  ADD COLUMN grace_days       smallint NOT NULL DEFAULT 7 CHECK (grace_days BETWEEN 0 AND 120),
  -- 'nonpayment' (automatic): office read-only, guards keep working (D-101). 'manual': guards blocked too.
  ADD COLUMN suspended_for    text CHECK (suspended_for IN ('manual', 'nonpayment')),
  ADD CONSTRAINT tenants_plan_fk FOREIGN KEY (plan_code) REFERENCES plans (code);
--> statement-breakpoint
-- Pauses that exist already were made by hand.
UPDATE tenants SET suspended_for = 'manual' WHERE status = 'suspended';
--> statement-breakpoint
ALTER TABLE tenants
  ADD CONSTRAINT tenants_suspended_for_ck CHECK ((status = 'suspended') = (suspended_for IS NOT NULL));
--> statement-breakpoint

-- ── usage meter (one row per company per day, company time) ──────────────────────────────────────
CREATE TABLE usage_daily (
  tenant_id         uuid NOT NULL REFERENCES tenants (id),
  date              date NOT NULL,
  -- Guards with a shift that day (not replaced, cancelled or on leave): the billing basis (D-099).
  active_guards     integer NOT NULL CHECK (active_guards >= 0),
  guard_accounts    integer NOT NULL CHECK (guard_accounts >= 0),
  sites             integer NOT NULL CHECK (sites >= 0),
  storage_bytes     bigint CHECK (storage_bytes >= 0),
  messages          integer NOT NULL CHECK (messages >= 0),
  last_activity_at  timestamptz,
  status            text NOT NULL,
  plan_code         text NOT NULL,
  -- Counted on invoices: not on a trial plan and not archived.
  billable          boolean NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, date)
);
--> statement-breakpoint
CALL app.enable_tenant_rls('usage_daily');
--> statement-breakpoint

-- ── invoices and payments ────────────────────────────────────────────────────────────────────────
CREATE SEQUENCE invoice_number_seq;
--> statement-breakpoint
CREATE TABLE invoices (
  id                 uuid PRIMARY KEY,
  tenant_id          uuid NOT NULL REFERENCES tenants (id),
  -- Given when issued ("INV-2026-000123"), so drafts leave no gaps. One sequence for the whole
  -- platform keeps numbers unique; the unique key leads with tenant_id like every tenant index.
  number             text,
  year               smallint NOT NULL CHECK (year BETWEEN 2000 AND 2200),
  month              smallint NOT NULL CHECK (month BETWEEN 1 AND 12),
  status             text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'issued', 'paid', 'void')),
  currency           char(3) NOT NULL,
  plan_code          text NOT NULL,
  -- [{ kind, description, quantityHundredths, unitMinor, amountMinor }]
  lines              jsonb NOT NULL DEFAULT '[]'::jsonb,
  total_minor        bigint NOT NULL,
  paid_minor         bigint NOT NULL DEFAULT 0 CHECK (paid_minor >= 0),
  active_guard_days  integer NOT NULL DEFAULT 0,
  -- Why a draft cannot be issued yet, e.g. 'no_price' (the plan has no price in this currency).
  problem            text CHECK (length(problem) <= 40),
  issued_at          timestamptz,
  due_at             timestamptz,
  paid_at            timestamptz,
  voided_at          timestamptz,
  void_reason        text CHECK (length(void_reason) <= 500),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, number),
  CHECK ((status IN ('issued', 'paid')) = (number IS NOT NULL AND issued_at IS NOT NULL AND due_at IS NOT NULL) OR status = 'void')
);
--> statement-breakpoint
-- One live invoice per company per month (a voided one can be replaced).
CREATE UNIQUE INDEX invoices_month_key ON invoices (tenant_id, year, month) WHERE status <> 'void';
--> statement-breakpoint
CREATE INDEX invoices_unpaid_idx ON invoices (tenant_id, due_at) WHERE status = 'issued';
--> statement-breakpoint
CALL app.enable_tenant_rls('invoices');
--> statement-breakpoint
CALL app.track_updated_at('invoices');
--> statement-breakpoint
-- Companies only read their invoices; the platform writes them.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON invoices FROM guardops_app;
--> statement-breakpoint

CREATE TABLE invoice_payments (
  id            uuid PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants (id),
  invoice_id    uuid NOT NULL,
  amount_minor  bigint NOT NULL CHECK (amount_minor > 0),
  method        text NOT NULL CHECK (method IN ('bank', 'mobile_money', 'cash', 'other')),
  reference     text NOT NULL CHECK (length(reference) BETWEEN 2 AND 120),
  paid_on       date NOT NULL,
  note          text CHECK (length(note) <= 500),
  recorded_by   uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES invoices (tenant_id, id)
);
--> statement-breakpoint
CREATE INDEX invoice_payments_invoice_idx ON invoice_payments (tenant_id, invoice_id);
--> statement-breakpoint
CALL app.enable_tenant_rls('invoice_payments');
--> statement-breakpoint
CALL app.make_append_only('invoice_payments');
--> statement-breakpoint
REVOKE INSERT ON invoice_payments FROM guardops_app;
--> statement-breakpoint

-- ── support "view as company" (D-103) ───────────────────────────────────────────────────────────
CREATE TABLE impersonation_sessions (
  id                  uuid PRIMARY KEY,
  tenant_id           uuid NOT NULL REFERENCES tenants (id),
  platform_user_id    uuid NOT NULL,
  platform_user_name  text NOT NULL CHECK (length(platform_user_name) <= 120),
  reason              text NOT NULL CHECK (length(reason) BETWEEN 10 AND 500),
  -- Which company user's view is shown (the oldest owner).
  as_user_id          uuid NOT NULL,
  -- One-time code the browser swaps for the read-only session cookie (hash only).
  code_hash           text,
  started_at          timestamptz NOT NULL DEFAULT now(),
  expires_at          timestamptz NOT NULL,
  ended_at            timestamptz,
  ended_by            text CHECK (ended_by IN ('support', 'expired', 'platform')),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, as_user_id) REFERENCES users (tenant_id, id)
);
--> statement-breakpoint
CREATE INDEX impersonation_sessions_tenant_idx ON impersonation_sessions (tenant_id, started_at DESC);
--> statement-breakpoint
CALL app.enable_tenant_rls('impersonation_sessions');
--> statement-breakpoint
-- The app may only read sessions and end one (the "End" button in the banner).
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON impersonation_sessions FROM guardops_app;
--> statement-breakpoint
GRANT UPDATE (ended_at, ended_by, code_hash) ON impersonation_sessions TO guardops_app;
