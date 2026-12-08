/**
 * Backup / restore drill (SPEC §18 Phase 10, DECISIONS D-111), run on every CI build: the same commands
 * as infra/backup/backup.sh and restore.sh, on a real Postgres + PostGIS + TimescaleDB with the demo
 * company in it. After the restore every table has the same number of rows, the hypertables are still
 * hypertables, and tenant isolation (RLS) still holds for the app role.
 */
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedDemo } from "../src/seed/demo";
import { hasDocker, startTestDb, type TestDb } from "./support/pg";

describe.skipIf(!hasDocker)("backup and restore drill", () => {
  let db: TestDb;
  let tenantId: string;
  const sh = async (cmd: string) => {
    const r = await db.container.exec(["bash", "-c", cmd], { env: { PGPASSWORD: "postgres" } });
    if (r.exitCode !== 0) throw new Error(`${cmd}\n→ exit ${r.exitCode}\n${r.output}`);
    return r.output;
  };
  const urlFor = (database: string, user = "postgres", password = "postgres") => {
    const u = new URL(db.superUrl);
    u.pathname = `/${database}`;
    u.username = user;
    u.password = password;
    return u.toString();
  };
  async function tableCounts(database: string): Promise<Record<string, number>> {
    const c = new pg.Client({ connectionString: urlFor(database) });
    await c.connect();
    try {
      const tables = await c.query<{ t: string }>(
        `select table_name t from information_schema.tables
          where table_schema = 'public' and table_type = 'BASE TABLE' order by 1`,
      );
      const out: Record<string, number> = {};
      for (const { t } of tables.rows)
        out[t] = (await c.query<{ n: number }>(`select count(*)::int n from "${t}"`)).rows[0]!.n;
      return out;
    } finally {
      await c.end();
    }
  }

  beforeAll(async () => {
    db = await startTestDb();
    const pool = new pg.Pool({ connectionString: db.platformUrl });
    const res = await seedDemo(pool, {
      guards: 20,
      sites: 3,
      daysBack: 10,
      daysAhead: 2,
      slug: "drill",
      ownerEmail: "owner@drill.test",
      ownerPassword: "a-long-demo-password",
      pin: "2468",
      dataKey: "test-data-key-0123456789abcdefghij",
      seed: 11,
      billingHistory: true,
    });
    tenantId = res.tenantId;
    await pool.end();
  }, 300_000);
  afterAll(async () => {
    await db?.stop();
  });

  it("restores every row, the hypertables and tenant isolation", async () => {
    const started = Date.now();
    // backup.sh
    await sh("pg_dump -h localhost -U postgres -d guardops -Fc -Z 6 -f /tmp/drill.dump");
    const size = Number((await sh("stat -c %s /tmp/drill.dump")).trim());
    expect(size).toBeGreaterThan(10_000);
    // restore.sh (into a new database next to the live one)
    const psql = (d: string, sql: string) =>
      sh(`psql -h localhost -U postgres -v ON_ERROR_STOP=1 -d ${d} -c "${sql}"`);
    await psql("postgres", "CREATE DATABASE guardops_restore");
    await psql(
      "guardops_restore",
      "CREATE EXTENSION IF NOT EXISTS timescaledb; SELECT timescaledb_pre_restore();",
    );
    // pg_restore exits non-zero on harmless Timescale catalog warnings; the checks below decide.
    await db.container.exec(
      [
        "bash",
        "-c",
        "pg_restore -h localhost -U postgres -d guardops_restore --no-owner --role=postgres /tmp/drill.dump",
      ],
      { env: { PGPASSWORD: "postgres" } },
    );
    await psql("guardops_restore", "SELECT timescaledb_post_restore();");
    await psql("guardops_restore", "GRANT CONNECT ON DATABASE guardops_restore TO guardops_app");
    const seconds = (Date.now() - started) / 1000;

    const [live, restored] = await Promise.all([
      tableCounts("guardops"),
      tableCounts("guardops_restore"),
    ]);
    expect(Object.keys(restored).length).toBeGreaterThan(40);
    expect(restored).toEqual(live);
    expect(live.users).toBeGreaterThan(20);
    expect(live.invoices).toBe(2);

    const hyper = `select count(*)::int n from timescaledb_information.hypertables`;
    const a = new pg.Client({ connectionString: urlFor("guardops") });
    const b = new pg.Client({ connectionString: urlFor("guardops_restore") });
    await Promise.all([a.connect(), b.connect()]);
    expect((await b.query(hyper)).rows[0].n).toBe((await a.query(hyper)).rows[0].n);
    expect((await b.query(hyper)).rows[0].n).toBeGreaterThanOrEqual(2);
    await Promise.all([a.end(), b.end()]);

    // Tenant isolation survived: the app role sees nothing without a company, and only its own with one.
    const app = new pg.Client({
      connectionString: urlFor("guardops_restore", "guardops_app", "app"),
    });
    await app.connect();
    try {
      expect((await app.query("select count(*)::int n from users")).rows[0].n).toBe(0);
      await app.query("begin");
      await app.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
      expect((await app.query("select count(*)::int n from users")).rows[0].n).toBe(live.users);
      await app.query("rollback");
    } finally {
      await app.end();
    }
    console.warn(
      `backup/restore drill: ${live.users} users, dump ${(size / 1024).toFixed(0)} KB, ${seconds.toFixed(1)} s`,
    );
  }, 300_000);
});
