#!/bin/bash
# Creates least-privilege database roles (spec §7, §9.8). Runs once, on first container start.
#   guardops_migrator  — owns the schema, runs migrations. Not a superuser.
#   guardops_app       — used by API/worker per-tenant requests. NOSUPERUSER, NOBYPASSRLS. RLS applies.
#   guardops_platform  — explicit cross-tenant role for platform/worker code. Every use is audit-logged (Phase 1).
set -euo pipefail

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-EOSQL
  CREATE ROLE guardops_migrator LOGIN PASSWORD '${MIGRATOR_DB_PASSWORD}' NOSUPERUSER NOBYPASSRLS;
  CREATE ROLE guardops_app      LOGIN PASSWORD '${APP_DB_PASSWORD}'      NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  CREATE ROLE guardops_platform LOGIN PASSWORD '${PLATFORM_DB_PASSWORD}' NOSUPERUSER BYPASSRLS   NOCREATEDB NOCREATEROLE;

  GRANT CONNECT ON DATABASE ${POSTGRES_DB} TO guardops_app, guardops_platform, guardops_migrator;
  ALTER DATABASE ${POSTGRES_DB} OWNER TO guardops_migrator;
  ALTER SCHEMA public OWNER TO guardops_migrator;

  -- Extensions need superuser to install; the migration then only runs CREATE EXTENSION IF NOT EXISTS (no-op).
  CREATE EXTENSION IF NOT EXISTS postgis;
  CREATE EXTENSION IF NOT EXISTS timescaledb;
  CREATE EXTENSION IF NOT EXISTS pgcrypto;
  CREATE EXTENSION IF NOT EXISTS btree_gist;
EOSQL
