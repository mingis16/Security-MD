/**
 * Integration test: the foundation migration applies to a FRESH database and the safety helpers work.
 * Uses Testcontainers with the same image as docker-compose (Postgres + PostGIS + TimescaleDB).
 *
 * Needs Docker. In CI (CI=true) a missing Docker is a hard failure; locally the suite is skipped with a
 * loud message so unit tests can still run on machines without Docker.
 */
import { execSync } from "node:child_process";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newId } from "../src/client";
import { runMigrations } from "../src/migrate";

function dockerAvailable(): boolean {
  try {
    execSync("docker info", { stdio: "ignore", timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
}

const hasDocker = dockerAvailable();
if (!hasDocker) {
  if (process.env.CI) throw new Error("Docker is required for integration tests in CI.");
  console.warn("\n⚠️  SKIPPING DB integration tests: Docker is not available on this machine.\n");
}

describe.skipIf(!hasDocker)("database foundation (fresh DB)", () => {
  let container: StartedPostgreSqlContainer;
  let admin: pg.Client;
  let appUrl: string;

  beforeAll(async () => {
    container = await new PostgreSqlContainer("timescale/timescaledb-ha:pg17")
      .withDatabase("guardops")
      .withUsername("postgres")
      .withPassword("postgres")
      .start();

    admin = new pg.Client({ connectionString: container.getConnectionUri() });
    await admin.connect();
    // Same roles as infra/docker/initdb/01-roles.sh.
    await admin.query(`
      CREATE ROLE guardops_app LOGIN PASSWORD 'app' NOSUPERUSER NOBYPASSRLS;
      CREATE ROLE guardops_platform LOGIN PASSWORD 'platform' NOSUPERUSER BYPASSRLS;
    `);

    await runMigrations(container.getConnectionUri());

    const u = new URL(container.getConnectionUri());
    u.username = "guardops_app";
    u.password = "app";
    appUrl = u.toString();
  }, 300_000);

  afterAll(async () => {
    await admin?.end();
    await container?.stop();
  });

  it("has PostGIS and TimescaleDB installed", async () => {
    const { rows } = await admin.query<{ extname: string }>(
      "select extname from pg_extension where extname in ('postgis','timescaledb') order by 1",
    );
    expect(rows.map((r) => r.extname)).toEqual(["postgis", "timescaledb"]);

    // Freetown city centre → ~1.1 km east: geography distance in metres works.
    const d = await admin.query<{ m: number }>(
      "select ST_Distance(ST_MakePoint(-13.2317,8.4840)::geography, ST_MakePoint(-13.2217,8.4840)::geography) as m",
    );
    expect(d.rows[0]!.m).toBeGreaterThan(1000);
    expect(d.rows[0]!.m).toBeLessThan(1200);
  });

  it("re-running migrations is a no-op", async () => {
    await expect(runMigrations(container.getConnectionUri())).resolves.toBeUndefined();
  });

  it("RLS helper isolates tenants for the app role", async () => {
    await admin.query(`
      create table rls_probe (id uuid primary key, tenant_id uuid not null, note text);
      call app.enable_tenant_rls('rls_probe');
    `);
    const tA = newId();
    const tB = newId();

    const app = new pg.Client({ connectionString: appUrl });
    await app.connect();
    try {
      const asTenant = async <T>(tenant: string | null, fn: () => Promise<T>) => {
        await app.query("begin");
        try {
          if (tenant) await app.query("select set_config('app.tenant_id', $1, true)", [tenant]);
          return await fn();
        } finally {
          await app.query("rollback");
        }
      };
      await app.query("begin");
      await app.query("select set_config('app.tenant_id', $1, true)", [tA]);
      await app.query("insert into rls_probe values ($1, $2, 'A')", [newId(), tA]);
      await app.query("commit");

      // Tenant B cannot see A's row.
      const seenByB = await asTenant(tB, () => app.query("select * from rls_probe"));
      expect(seenByB.rowCount).toBe(0);
      // No tenant context ⇒ nothing visible.
      const seenByNone = await asTenant(null, () => app.query("select * from rls_probe"));
      expect(seenByNone.rowCount).toBe(0);
      // Tenant B cannot insert a row claiming to be A.
      await expect(
        asTenant(tB, () => app.query("insert into rls_probe values ($1, $2, 'x')", [newId(), tA])),
      ).rejects.toThrow(/row-level security/);
      // Tenant B's UPDATE/DELETE of A's row affects nothing.
      const upd = await asTenant(tB, () => app.query("update rls_probe set note = 'hacked'"));
      expect(upd.rowCount).toBe(0);
      const del = await asTenant(tB, () => app.query("delete from rls_probe"));
      expect(del.rowCount).toBe(0);
      // Tenant A sees its own row.
      const seenByA = await asTenant(tA, () => app.query("select note from rls_probe"));
      expect(seenByA.rows).toEqual([{ note: "A" }]);
    } finally {
      await app.end();
    }
  });

  it("app role is not superuser and cannot bypass RLS", async () => {
    const { rows } = await admin.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      "select rolsuper, rolbypassrls from pg_roles where rolname = 'guardops_app'",
    );
    expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  it("append-only helper blocks UPDATE and DELETE (even for the table owner)", async () => {
    await admin.query(`
      create table append_probe (id uuid primary key, v text);
      call app.make_append_only('append_probe');
      insert into append_probe values ('${newId()}', 'original');
    `);
    await expect(admin.query("update append_probe set v = 'changed'")).rejects.toThrow(
      /append-only/,
    );
    await expect(admin.query("delete from append_probe")).rejects.toThrow(/append-only/);
    const app = new pg.Client({ connectionString: appUrl });
    await app.connect();
    try {
      await expect(app.query("update append_probe set v = 'x'")).rejects.toThrow(
        /permission denied|append-only/,
      );
    } finally {
      await app.end();
    }
  });

  it("TimescaleDB hypertables can be created", async () => {
    await admin.query(`
      create table ts_probe (time timestamptz not null, tenant_id uuid not null, v int);
      select create_hypertable('ts_probe', by_range('time'));
    `);
    const { rows } = await admin.query(
      "select hypertable_name from timescaledb_information.hypertables where hypertable_name = 'ts_probe'",
    );
    expect(rows).toHaveLength(1);
  });

  it("updated_at helper bumps the timestamp", async () => {
    await admin.query(`
      create table upd_probe (id int primary key, v text, updated_at timestamptz not null default '2000-01-01');
      call app.track_updated_at('upd_probe');
      insert into upd_probe values (1, 'a');
      update upd_probe set v = 'b' where id = 1;
    `);
    const { rows } = await admin.query<{ updated_at: Date }>("select updated_at from upd_probe");
    expect(rows[0]!.updated_at.getUTCFullYear()).toBeGreaterThan(2000);
  });
});
