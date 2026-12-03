/**
 * Shared Testcontainers setup for DB integration tests: a FRESH Postgres + PostGIS + TimescaleDB with the
 * same three roles as infra/docker/initdb, and all migrations applied.
 *
 * In CI (CI=true) a missing Docker is a hard failure; locally the suites skip with a loud warning.
 */
import { execSync } from "node:child_process";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import pg from "pg";
import { runMigrations } from "../../src/migrate";

export function dockerAvailable(): boolean {
  try {
    execSync("docker info", { stdio: "ignore", timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
}

export const hasDocker = dockerAvailable();
if (!hasDocker) {
  if (process.env.CI) throw new Error("Docker is required for integration tests in CI.");
  console.warn("\n⚠️  SKIPPING DB integration tests: Docker is not available on this machine.\n");
}

export interface TestDb {
  container: StartedPostgreSqlContainer;
  /** Superuser connection (fixtures only — never what the app uses). */
  admin: pg.Client;
  superUrl: string;
  appUrl: string;
  platformUrl: string;
  stop(): Promise<void>;
}

function withUser(url: string, user: string, password: string): string {
  const u = new URL(url);
  u.username = user;
  u.password = password;
  return u.toString();
}

export async function startTestDb(): Promise<TestDb> {
  const container = await new PostgreSqlContainer("timescale/timescaledb-ha:pg17")
    .withDatabase("guardops")
    .withUsername("postgres")
    .withPassword("postgres")
    .start();
  const superUrl = container.getConnectionUri();
  const admin = new pg.Client({ connectionString: superUrl });
  await admin.connect();
  await admin.query(`
    CREATE ROLE guardops_app LOGIN PASSWORD 'app' NOSUPERUSER NOBYPASSRLS;
    CREATE ROLE guardops_platform LOGIN PASSWORD 'platform' NOSUPERUSER BYPASSRLS;
  `);
  await runMigrations(superUrl);
  return {
    container,
    admin,
    superUrl,
    appUrl: withUser(superUrl, "guardops_app", "app"),
    platformUrl: withUser(superUrl, "guardops_platform", "platform"),
    async stop() {
      await admin.end();
      await container.stop();
    },
  };
}

/** Runs `fn` on `client` inside a transaction scoped to `tenantId` (or none), always rolled back. */
export async function asTenant<T>(
  client: pg.Client,
  tenantId: string | null,
  fn: () => Promise<T>,
): Promise<T> {
  await client.query("begin");
  try {
    if (tenantId) await client.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
    return await fn();
  } finally {
    await client.query("rollback");
  }
}
