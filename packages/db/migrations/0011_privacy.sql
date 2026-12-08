-- Phase 10 (SPEC §16 "export or delete a guard's personal data", DECISIONS D-119): when a guard's
-- personal data was erased on request. The row stays (pay records, payslips, attendance events and the
-- activity log point at it) but holds no name, phone, badge, sign-in or payout details any more.
ALTER TABLE users ADD COLUMN erased_at timestamptz;
--> statement-breakpoint
-- An erased person can never be switched back on or restored.
ALTER TABLE users
  ADD CONSTRAINT users_erased_is_final
  CHECK (erased_at IS NULL OR (status = 'disabled' AND deleted_at IS NOT NULL AND full_name = 'Erased person'));
