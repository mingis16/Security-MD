-- Phase 10 (SPEC §18 "optional hash chain", DECISIONS D-116): a nightly seal over each company's
-- attendance events and activity log. attendance_events and audit_logs are already append-only for the
-- app; the seal also shows changes made by anyone with direct database access (a restored old copy, a
-- hand edit). Each day's digest covers that day's rows and the previous seal's digest, so changing or
-- removing one row breaks every later day. Written by the worker (platform role); companies read only.
CREATE TABLE integrity_seals (
  id           uuid PRIMARY KEY,
  tenant_id    uuid NOT NULL REFERENCES tenants (id),
  kind         text NOT NULL CHECK (kind IN ('attendance', 'audit')),
  -- UTC day of server_received_at (attendance) / created_at (audit)
  day          date NOT NULL,
  row_count    integer NOT NULL CHECK (row_count > 0),
  digest       text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  prev_digest  text CHECK (prev_digest ~ '^[0-9a-f]{64}$'),
  sealed_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, kind, day)
);
--> statement-breakpoint
CALL app.enable_tenant_rls('integrity_seals');
--> statement-breakpoint
CALL app.make_append_only('integrity_seals');
--> statement-breakpoint
REVOKE INSERT ON integrity_seals FROM guardops_app;
--> statement-breakpoint
-- The nightly seal reads one company's rows for one UTC day.
CREATE INDEX audit_logs_created_idx ON audit_logs (tenant_id, created_at);
--> statement-breakpoint
CREATE INDEX attendance_events_received_idx ON attendance_events (tenant_id, server_received_at);
