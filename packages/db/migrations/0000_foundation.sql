-- Phase 0 foundation: extensions + reusable helpers that every later table uses.
-- Hand-written SQL (RLS, triggers, hypertables live here; Drizzle generates plain table DDL). See DECISIONS D-004.

CREATE EXTENSION IF NOT EXISTS postgis;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS timescaledb;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pgcrypto;
--> statement-breakpoint

CREATE SCHEMA IF NOT EXISTS app;
--> statement-breakpoint

-- The tenant of the current transaction, set by `SET LOCAL app.tenant_id = '...'` (via set_config(..., true)).
-- Returns NULL when unset, so RLS policies match nothing: no tenant context ⇒ no rows. Safe with PgBouncer
-- transaction pooling because the setting is transaction-local.
CREATE OR REPLACE FUNCTION app.current_tenant_id() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid $$;
--> statement-breakpoint

-- Keeps updated_at current on editable tables.
CREATE OR REPLACE FUNCTION app.set_updated_at() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;
--> statement-breakpoint

-- Append-only guard (spec §9.8): rejects UPDATE/DELETE even if a grant is added by mistake.
CREATE OR REPLACE FUNCTION app.forbid_mutation() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  RAISE EXCEPTION 'table % is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END $$;
--> statement-breakpoint

-- Applies the standard tenant-isolation policy to a table with a tenant_id column (spec §7).
-- FORCE makes the table owner obey RLS too.
CREATE OR REPLACE PROCEDURE app.enable_tenant_rls(tbl regclass)
  LANGUAGE plpgsql
  AS $$
BEGIN
  EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
  EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
  EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', tbl);
  EXECUTE format(
    'CREATE POLICY tenant_isolation ON %s USING (tenant_id = app.current_tenant_id()) '
    'WITH CHECK (tenant_id = app.current_tenant_id())',
    tbl);
END $$;
--> statement-breakpoint

-- Makes a table append-only for the app role: INSERT/SELECT only, plus a trigger as a second line of defence.
CREATE OR REPLACE PROCEDURE app.make_append_only(tbl regclass)
  LANGUAGE plpgsql
  AS $$
BEGIN
  EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON %s FROM guardops_app', tbl);
  EXECUTE format('DROP TRIGGER IF EXISTS forbid_mutation ON %s', tbl);
  EXECUTE format(
    'CREATE TRIGGER forbid_mutation BEFORE UPDATE OR DELETE ON %s '
    'FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation()',
    tbl);
END $$;
--> statement-breakpoint

-- Adds the updated_at trigger to an editable table.
CREATE OR REPLACE PROCEDURE app.track_updated_at(tbl regclass)
  LANGUAGE plpgsql
  AS $$
BEGIN
  EXECUTE format('DROP TRIGGER IF EXISTS set_updated_at ON %s', tbl);
  EXECUTE format(
    'CREATE TRIGGER set_updated_at BEFORE UPDATE ON %s FOR EACH ROW EXECUTE FUNCTION app.set_updated_at()',
    tbl);
END $$;
--> statement-breakpoint

-- Least-privilege grants for the runtime roles (created by infra/docker/initdb or the ops runbook).
GRANT USAGE ON SCHEMA public, app TO guardops_app, guardops_platform;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.current_tenant_id() TO guardops_app, guardops_platform;
--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO guardops_app, guardops_platform;
--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO guardops_app, guardops_platform;
