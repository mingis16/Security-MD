-- Phase 10 (SPEC §12.3, DECISIONS D-121): a client contact can stop the morning report email (from
-- the client portal), or the office can stop it for them. NULL = the report is sent.
ALTER TABLE users ADD COLUMN daily_report_off_at timestamptz;
