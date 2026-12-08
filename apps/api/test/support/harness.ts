/**
 * Shared set-up for API integration tests: a fresh Postgres (PostGIS + Timescale) and Redis in Docker,
 * migrations, the real Nest app, and helpers for signing people in through the real HTTP API.
 */
import "reflect-metadata";
import { execSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { createDb, type Db, newId } from "@guardops/db";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import request from "supertest";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import { expect } from "vitest";
import { hashSecret } from "../../src/auth/crypto/passwords.js";
import { base32Decode, hotp, totpStep } from "../../src/auth/crypto/totp.js";
import { createApp } from "../../src/bootstrap.js";
import { type ConsoleMailer, Mailer } from "../../src/mail/mailer.js";

export function dockerAvailable(): boolean {
  try {
    execSync("docker info", { stdio: "ignore", timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
}

const MIGRATIONS = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "..",
  "packages",
  "db",
  "migrations",
);

/** A browser-like cookie jar per person, so each actor has their own session + CSRF token. */
export class Actor {
  readonly jar = new Map<string, string>();
  absorb(res: request.Response): request.Response {
    const raw = res.headers["set-cookie"] as unknown as string[] | undefined;
    for (const line of raw ?? []) {
      const [pair, ...attrs] = line.split(";");
      const eq = pair!.indexOf("=");
      const name = pair!.slice(0, eq).trim();
      const value = pair!.slice(eq + 1).trim();
      const expired =
        !value || attrs.some((a) => /max-age=0/i.test(a) || /expires=thu, 01 jan 1970/i.test(a));
      if (expired) this.jar.delete(name);
      else this.jar.set(name, value);
    }
    return res;
  }
  get cookie(): string {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  get csrf(): string {
    return this.jar.get("go_csrf") ?? "";
  }
}

export const totp = (secret: string, offset = 0) =>
  hotp(base32Decode(secret), totpStep(Date.now()) + offset);

export interface Stack {
  app: NestFastifyApplication;
  http: ReturnType<NestFastifyApplication["getHttpServer"]>;
  admin: pg.Client;
  mail: ConsoleMailer;
  /** App-role connection (RLS on), e.g. to run worker jobs inside the test. */
  appDb: Db;
  platformDb: Db;
  stop(): Promise<void>;
}

export async function startStack(): Promise<Stack> {
  const [pgc, redis]: [StartedPostgreSqlContainer, StartedTestContainer] = await Promise.all([
    new PostgreSqlContainer("timescale/timescaledb-ha:pg17")
      .withDatabase("guardops")
      .withUsername("postgres")
      .withPassword("postgres")
      .start(),
    new GenericContainer("redis:8-alpine").withExposedPorts(6379).start(),
  ]);
  const superUrl = pgc.getConnectionUri();
  const admin = new pg.Client({ connectionString: superUrl });
  await admin.connect();
  await admin.query(`
    CREATE ROLE guardops_app LOGIN PASSWORD 'app' NOSUPERUSER NOBYPASSRLS;
    CREATE ROLE guardops_platform LOGIN PASSWORD 'platform' NOSUPERUSER BYPASSRLS;
  `);
  const m = createDb({ connectionString: superUrl, max: 1 });
  await migrate(m.db, { migrationsFolder: MIGRATIONS });
  await m.pool.end();

  const as = (user: string, pw: string) => {
    const u = new URL(superUrl);
    u.username = user;
    u.password = pw;
    return u.toString();
  };
  Object.assign(process.env, {
    NODE_ENV: "test",
    LOG_LEVEL: "error",
    DATABASE_URL: as("guardops_app", "app"),
    DATABASE_PLATFORM_URL: as("guardops_platform", "platform"),
    REDIS_URL: `redis://${redis.getHost()}:${redis.getMappedPort(6379)}`,
    AUTH_JWT_SECRET: "int-test-jwt-secret-0123456789abcdefghijkl",
    AUTH_DATA_KEY: "int-test-data-key-0123456789abcdefghijklmn",
    MAIL_PROVIDER: "console",
    STORAGE_PROVIDER: "memory",
    QUEUE_PROVIDER: "memory",
    GEOCODER: "none",
  });
  const app = await createApp({ bufferLogs: false });
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  const appConn = createDb({ connectionString: as("guardops_app", "app"), max: 4 });
  const platformConn = createDb({ connectionString: as("guardops_platform", "platform"), max: 2 });

  await admin.query(
    `insert into platform_users (id, email, full_name, role, password_hash) values ($1, 'founder@platform.test', 'Founder', 'SUPER_ADMIN', $2)`,
    [newId(), await hashSecret("platform password 1")],
  );

  return {
    app,
    http: app.getHttpServer(),
    admin,
    mail: app.get(Mailer) as ConsoleMailer,
    appDb: appConn.db,
    platformDb: platformConn.db,
    async stop() {
      await app.close();
      await Promise.all([appConn.pool.end(), platformConn.pool.end()]);
      await admin.end();
      await Promise.all([pgc.stop(), redis.stop()]);
    },
  };
}

export function client(stack: Stack) {
  const { http } = stack;
  const get = (a: Actor, url: string) => request(http).get(url).set("cookie", a.cookie);
  const send = (
    a: Actor,
    method: "post" | "put" | "patch" | "delete",
    url: string,
    body?: object,
  ) =>
    request(http)
      [method](url)
      .set("cookie", a.cookie)
      .set("x-csrf-token", a.csrf)
      .send(body ?? {});
  const upload = (
    a: Actor,
    method: "post" | "put",
    url: string,
    contentType: string,
    body: Buffer,
    fileName?: string,
  ) => {
    const r = request(http)
      [method](url)
      .set("cookie", a.cookie)
      .set("x-csrf-token", a.csrf)
      .set("content-type", contentType);
    if (fileName) r.set("x-file-name", encodeURIComponent(fileName));
    return r.send(body);
  };

  /** Full web sign-in including MFA (set up on first sign-in). Returns the TOTP secret. */
  async function webLogin(
    a: Actor,
    base: "/v1/auth" | "/v1/platform/auth",
    email: string,
    password: string,
  ) {
    const r = await request(http).post(`${base}/login`).send({ email, password }).expect(200);
    if (r.body.next === "done") return a.absorb(r) && "";
    expect(r.body.next).toBe("mfa_setup");
    const s = await request(http)
      .post(`${base}/mfa/setup`)
      .send({ mfaToken: r.body.mfaToken })
      .expect(200);
    const c = await request(http)
      .post(`${base}/mfa/confirm`)
      .send({ mfaToken: r.body.mfaToken, code: totp(s.body.secret) })
      .expect(200);
    a.absorb(c);
    return s.body.secret as string;
  }

  function lastInviteToken(to: string) {
    const m = [...stack.mail.sent].reverse().find((x) => x.to === to);
    const token = m?.text.match(/\/invite#(\S+)/)?.[1];
    if (!token) throw new Error(`no invite email for ${to}`);
    return token;
  }

  async function acceptInvite(email: string, fullName: string, password: string) {
    await request(http)
      .post("/v1/invitations/accept")
      .send({ token: lastInviteToken(email), fullName, password })
      .expect(200);
  }

  /**
   * Platform creates a company; its owner accepts the invite and signs in. New companies start on the
   * trial plan (50 guards, Phase 9); tests with more guards pass `plan: "premium"` (no guard limit),
   * as a real company that size would be.
   */
  async function newCompany(name: string, ownerEmail: string, opts: { plan?: string } = {}) {
    const platform = new Actor();
    await webLogin(platform, "/v1/platform/auth", "founder@platform.test", "platform password 1");
    const res = await send(platform, "post", "/v1/platform/tenants", {
      name,
      country: "SL",
      timezone: "Africa/Freetown",
      currency: "SLE",
      locale: "en-SL",
      ownerEmail,
      ownerName: "Company Owner",
    }).expect(201);
    if (opts.plan)
      await send(platform, "post", `/v1/platform/tenants/${res.body.id}/plan`, {
        planCode: opts.plan,
        reason: "Test company size",
      }).expect(200);
    await acceptInvite(ownerEmail, "Company Owner", "owner password 123");
    const owner = new Actor();
    await webLogin(owner, "/v1/auth", ownerEmail, "owner password 123");
    return { tenantId: res.body.id as string, owner };
  }

  return { get, send, upload, webLogin, acceptInvite, newCompany };
}
