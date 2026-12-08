/**
 * Phase 1 "done when" (spec §18): a new agency can be created, complete the wizard and invite an admin —
 * proven end to end through the real HTTP API, on a fresh Postgres + PostGIS + Timescale and real Redis.
 * Also covers guard activation + PIN, refresh rotation, lockouts, suspension and API-level isolation.
 *
 * Needs Docker. In CI (CI=true) a missing Docker is a hard failure; locally it skips with a warning.
 */
import "reflect-metadata";
import { execSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { createDb, newId } from "@guardops/db";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import request from "supertest";
import { GenericContainer, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashSecret } from "../src/auth/crypto/passwords.js";
import { base32Decode, hotp, totpStep } from "../src/auth/crypto/totp.js";
import { createApp } from "../src/bootstrap.js";
import { type ConsoleMailer, Mailer } from "../src/mail/mailer.js";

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
  console.warn("\n⚠️  SKIPPING API integration tests: Docker is not available on this machine.\n");
}

const MIGRATIONS = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "packages",
  "db",
  "migrations",
);

/** A browser-like cookie jar per person, so each actor has their own session + CSRF token. */
class Actor {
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

const totp = (secret: string, offset = 0) =>
  hotp(base32Decode(secret), totpStep(Date.now()) + offset);

describe.skipIf(!hasDocker)("Phase 1 end to end (real DB + Redis)", () => {
  let pgc: StartedPostgreSqlContainer;
  let redis: StartedTestContainer;
  let admin: pg.Client;
  let app: NestFastifyApplication;
  let http: ReturnType<NestFastifyApplication["getHttpServer"]>;
  let mail: ConsoleMailer;

  const lastLink = (to: string) => {
    const m = [...mail.sent].reverse().find((x) => x.to === to);
    const token = m?.text.match(/\/invite#(\S+)/)?.[1];
    if (!token) throw new Error(`no invite email for ${to}`);
    return token;
  };

  const platform = new Actor();
  const owner = new Actor();
  let ownerSecret = "";
  let tenantId = "";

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

  /** Full web sign-in including MFA (setup on first sign-in, code afterwards). Returns the TOTP secret. */
  async function webLogin(
    a: Actor,
    base: "/v1/auth" | "/v1/platform/auth",
    email: string,
    password: string,
    secret?: string,
  ) {
    const r = await request(http).post(`${base}/login`).send({ email, password }).expect(200);
    if (r.body.next === "done") return { secret: "", res: a.absorb(r) };
    if (r.body.next === "mfa_setup") {
      const s = await request(http)
        .post(`${base}/mfa/setup`)
        .send({ mfaToken: r.body.mfaToken })
        .expect(200);
      expect(s.body.qrSvg).toContain("<svg");
      expect(s.body.otpauthUrl).toMatch(/^otpauth:\/\/totp\//);
      const c = await request(http)
        .post(`${base}/mfa/confirm`)
        .send({ mfaToken: r.body.mfaToken, code: totp(s.body.secret) })
        .expect(200);
      expect(c.body.next).toBe("done");
      a.absorb(c);
      return { secret: s.body.secret as string, res: c };
    }
    expect(r.body.next).toBe("mfa_verify");
    // +1 step: the current step's code was already used by the previous sign-in (replay protection).
    const v = await request(http)
      .post(`${base}/mfa/verify`)
      .send({ mfaToken: r.body.mfaToken, code: totp(secret!, 1) })
      .expect(200);
    a.absorb(v);
    return { secret: secret!, res: v };
  }

  async function acceptInvite(email: string, fullName: string, password: string) {
    const token = lastLink(email);
    const preview = await request(http).post("/v1/invitations/preview").send({ token }).expect(200);
    expect(preview.body.email).toBe(email);
    await request(http)
      .post("/v1/invitations/accept")
      .send({ token, fullName, password })
      .expect(200);
    return token;
  }

  beforeAll(async () => {
    [pgc, redis] = await Promise.all([
      new PostgreSqlContainer("timescale/timescaledb-ha:pg17")
        .withDatabase("guardops")
        .withUsername("postgres")
        .withPassword("postgres")
        .start(),
      new GenericContainer("redis:8-alpine").withExposedPorts(6379).start(),
    ]);
    const superUrl = pgc.getConnectionUri();
    admin = new pg.Client({ connectionString: superUrl });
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
    });
    app = await createApp({ bufferLogs: false });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    http = app.getHttpServer();
    mail = app.get(Mailer) as ConsoleMailer;

    // Platform bootstrap (same as scripts/bootstrap-super-admin.ts).
    await admin.query(
      `insert into platform_users (id, email, full_name, role, password_hash) values ($1, 'founder@platform.test', 'Founder', 'SUPER_ADMIN', $2)`,
      [newId(), await hashSecret("platform password 1")],
    );
  }, 600_000);

  afterAll(async () => {
    await app?.close();
    await admin?.end();
    await Promise.all([pgc?.stop(), redis?.stop()]);
  });

  it("platform super admin signs in with mandatory MFA", async () => {
    const { secret } = await webLogin(
      platform,
      "/v1/platform/auth",
      "founder@platform.test",
      "platform password 1",
    );
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    const me = await get(platform, "/v1/platform/auth/me").expect(200);
    expect(me.body.user).toMatchObject({ role: "SUPER_ADMIN", mfaEnabled: true });
  });

  it("platform creates a company on a trial and emails the owner an invitation", async () => {
    const res = await send(platform, "post", "/v1/platform/tenants", {
      name: "Lion Mountain Security",
      country: "SL",
      timezone: "Africa/Freetown",
      currency: "SLE",
      locale: "en-SL",
      ownerEmail: "owner@lionmountain.test",
      ownerName: "Fatmata Kamara",
    }).expect(201);
    expect(res.body).toMatchObject({
      slug: "lion-mountain-security",
      status: "trial",
      ownerInviteSent: true,
    });
    tenantId = res.body.id;
    const list = await get(platform, "/v1/platform/tenants").expect(200);
    expect(list.body.items[0]).toMatchObject({ name: "Lion Mountain Security", staff: 0 });
    const audit = await admin.query("select action from platform_audit_logs order by id");
    expect(audit.rows.map((r) => r.action)).toEqual(
      expect.arrayContaining([
        "platform.mfa_enabled",
        "platform.tenant_created",
        "platform.tenants.list",
      ]),
    );
  });

  it("the invitation link works once", async () => {
    const token = await acceptInvite(
      "owner@lionmountain.test",
      "Fatmata Kamara",
      "lion mountain owner 1",
    );
    const again = await request(http).post("/v1/invitations/preview").send({ token }).expect(410);
    expect(again.body.code).toBe("LINK_EXPIRED");
  });

  it("the owner signs in and must set up MFA first", async () => {
    ownerSecret = (
      await webLogin(owner, "/v1/auth", "owner@lionmountain.test", "lion mountain owner 1")
    ).secret;
    expect(ownerSecret).not.toBe("");
    const me = await get(owner, "/v1/auth/me").expect(200);
    expect(me.body.user).toMatchObject({ role: "OWNER", mfaEnabled: true });
    expect(me.body.company).toMatchObject({
      name: "Lion Mountain Security",
      onboardingCompleted: false,
      onboardingStep: 0,
    });
    expect(me.body.permissions).toContain("pay.read");
  });

  it("'done' is refused until the earlier wizard steps are saved", async () => {
    const r = await send(owner, "put", "/v1/company/onboarding/done").expect(400);
    expect(r.body.code).toBe("VALIDATION_FAILED");
  });

  it("the owner completes the 6-step wizard", async () => {
    await send(owner, "put", "/v1/company/onboarding/company", {
      name: "Lion Mountain Security Ltd",
      country: "SL",
      timezone: "Africa/Freetown",
      currency: "SLE",
      locale: "en-SL",
      branding: { primaryColor: "#0F766E" },
    }).expect(200);
    await send(owner, "put", "/v1/company/onboarding/workType", {
      workTypes: ["static", "event"],
    }).expect(200);
    await send(owner, "put", "/v1/company/onboarding/strictness", { strictness: "strict" }).expect(
      200,
    );
    // Plain-words validation: grace too long for a 20-minute interval is caught by the merged schema.
    await send(owner, "put", "/v1/company/onboarding/rules", {
      shiftRules: { lateAfterMinutes: 10, absentAfterMinutes: 90 },
      patrols: { enabled: true, intervalMinutes: 45 },
    }).expect(200);
    await send(owner, "put", "/v1/company/onboarding/pay", {
      pay: { dailyRateMethod: "FIXED_DAYS", fixedDays: 26, paydayOfMonth: 25 },
    }).expect(200);
    const done = await send(owner, "put", "/v1/company/onboarding/done").expect(200);
    expect(done.body).toMatchObject({
      name: "Lion Mountain Security Ltd",
      branding: { primaryColor: "#0F766E" },
      onboarding: { completedAt: expect.any(String) },
    });
    expect(done.body.settings).toMatchObject({
      workTypes: ["static", "event"],
      strictness: "strict",
      shiftRules: { lateAfterMinutes: 10, absentAfterMinutes: 90, maxHoursPerDay: 16 },
      patrols: { intervalMinutes: 45, graceMinutes: 10 },
      pay: { fixedDays: 26, paydayOfMonth: 25, maxDeductionPercent: 100 },
    });
  });

  it("invalid settings are refused with field errors", async () => {
    const r = await send(owner, "put", "/v1/company/settings", {
      patrols: { intervalMinutes: 15, earlyWindowMinutes: 5, graceMinutes: 10 },
    }).expect(400);
    expect(r.body.errors[0].path).toBe("patrols.graceMinutes");
  });

  const adminActor = new Actor();
  it("the owner invites an admin, who joins and must set up MFA", async () => {
    const inv = await send(owner, "post", "/v1/users/invitations", {
      email: "Admin@LionMountain.test",
      fullName: "Ibrahim Sesay",
      role: "ADMIN",
    }).expect(201);
    expect(inv.body).toMatchObject({
      email: "admin@lionmountain.test",
      role: "ADMIN",
      emailSent: true,
    });
    const open = await get(owner, "/v1/users/invitations").expect(200);
    expect(open.body.map((i: { email: string }) => i.email)).toContain("admin@lionmountain.test");
    await acceptInvite("admin@lionmountain.test", "Ibrahim Sesay", "admin password 1");
    const { secret } = await webLogin(
      adminActor,
      "/v1/auth",
      "admin@lionmountain.test",
      "admin password 1",
    );
    expect(secret).not.toBe("");
  });

  it("an admin cannot make an owner; nobody can change themselves", async () => {
    const r = await send(adminActor, "post", "/v1/users/invitations", {
      email: "boss@lionmountain.test",
      fullName: "New Boss",
      role: "OWNER",
    }).expect(403);
    expect(r.body.code).toBe("FORBIDDEN");
    const me = await get(owner, "/v1/auth/me");
    await send(owner, "patch", `/v1/users/${me.body.user.id}`, { role: "ADMIN" }).expect(403);
  });

  const supervisor = new Actor();
  it("supervisors join without MFA and can't see pay, users admin or the audit log", async () => {
    await send(owner, "post", "/v1/users/invitations", {
      email: "sup@lionmountain.test",
      fullName: "Mariama Bangura",
      role: "SUPERVISOR",
    }).expect(201);
    await acceptInvite("sup@lionmountain.test", "Mariama Bangura", "supervisor password 1");
    const { secret } = await webLogin(
      supervisor,
      "/v1/auth",
      "sup@lionmountain.test",
      "supervisor password 1",
    );
    expect(secret).toBe("");
    const me = await get(supervisor, "/v1/auth/me").expect(200);
    expect(me.body.permissions).not.toContain("pay.read");
    await get(supervisor, "/v1/audit").expect(403);
    await send(supervisor, "post", "/v1/users/invitations", {
      email: "x@y.test",
      fullName: "X Y",
      role: "SUPERVISOR",
    }).expect(403);
  });

  it("the same email can't join two companies", async () => {
    const r = await send(owner, "post", "/v1/users/invitations", {
      email: "sup@lionmountain.test",
      fullName: "Dup",
      role: "PAYROLL",
    }).expect(409);
    expect(r.body.code).toBe("CONFLICT");
  });

  it("the audit log recorded everything, newest first, with keyset pages", async () => {
    const page1 = await get(owner, "/v1/audit?limit=5").expect(200);
    expect(page1.body.items).toHaveLength(5);
    expect(page1.body.nextCursor).toBeTruthy();
    const page2 = await get(owner, `/v1/audit?limit=5&cursor=${page1.body.nextCursor}`).expect(200);
    const ids = [...page1.body.items, ...page2.body.items].map((i: { id: string }) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
    const all = await get(owner, "/v1/audit?limit=100").expect(200);
    const actions = all.body.items.map((i: { action: string }) => i.action);
    for (const a of [
      "company.created",
      "user.joined",
      "auth.mfa_enabled",
      "company.onboarding_completed",
      "user.invited",
    ]) {
      expect(actions).toContain(a);
    }
    expect(JSON.stringify(all.body)).not.toMatch(/admin password 1|lion mountain owner 1/);
  });

  it("staff of another company see none of this company's data", async () => {
    const other = await send(platform, "post", "/v1/platform/tenants", {
      name: "Atlantic Guards",
      country: "GH",
      timezone: "Africa/Accra",
      currency: "GHS",
      locale: "en-GH",
      ownerEmail: "owner@atlantic.test",
      ownerName: "Kwame Mensah",
    }).expect(201);
    await acceptInvite("owner@atlantic.test", "Kwame Mensah", "atlantic owner pass 1");
    const atlantic = new Actor();
    await webLogin(atlantic, "/v1/auth", "owner@atlantic.test", "atlantic owner pass 1");
    const users = await get(atlantic, "/v1/users").expect(200);
    expect(users.body.items.map((u: { email: string }) => u.email)).toEqual([
      "owner@atlantic.test",
    ]);
    const audit = await get(atlantic, "/v1/audit?limit=100").expect(200);
    expect(
      audit.body.items.every((i: { action: string }) => !i.action.startsWith("user.invited")),
    ).toBe(true);
    const company = await get(atlantic, "/v1/company").expect(200);
    expect(company.body.id).toBe(other.body.id);
  });

  describe("guards", () => {
    let guardId = "";
    let code = "";
    let deviceId = "";
    let refresh = "";

    beforeAll(async () => {
      guardId = newId();
      // Staff CRUD is Phase 2; insert a guard directly.
      await admin.query(
        `insert into users (id, tenant_id, role, full_name, phone, badge_number) values ($1, $2, 'GUARD', 'Abu Conteh', '+23276000001', 'G-001')`,
        [guardId, tenantId],
      );
    });

    it("an admin creates a one-time 8-digit activation code", async () => {
      const r = await send(owner, "post", `/v1/staff/${guardId}/activation-code`).expect(201);
      expect(r.body.code).toMatch(/^\d{8}$/);
      code = r.body.code;
      await send(supervisor, "post", `/v1/staff/${guardId}/activation-code`).expect(403);
    });

    it("the guard activates the phone with the code and a new PIN", async () => {
      const r = await request(http)
        .post("/v1/auth/guard/activate")
        .send({
          code: `${code.slice(0, 4)}-${code.slice(4)}`,
          pin: "4826",
          device: { platform: "android", model: "Tecno Spark 20" },
        })
        .expect(200);
      expect(r.body).toMatchObject({ tenantId, user: { fullName: "Abu Conteh" } });
      deviceId = r.body.deviceId;
      refresh = r.body.refreshToken;
      // Bearer auth works for the phone, but a guard can't use admin endpoints.
      await request(http)
        .get("/v1/users")
        .set("authorization", `Bearer ${r.body.accessToken}`)
        .expect(403);
    });

    it("the code can't be used twice", async () => {
      const r = await request(http)
        .post("/v1/auth/guard/activate")
        .send({ code, pin: "1111", device: { platform: "android" } })
        .expect(400);
      expect(r.body.code).toBe("CODE_INVALID");
    });

    it("PIN sign-in on the bound phone", async () => {
      await request(http)
        .post("/v1/auth/guard/login")
        .send({ tenantId, deviceId, pin: "4826" })
        .expect(200);
      await request(http)
        .post("/v1/auth/guard/login")
        .send({ tenantId, deviceId: newId(), pin: "4826" })
        .expect(401);
    });

    it("refresh tokens rotate; the old one stops working", async () => {
      const r = await request(http)
        .post("/v1/auth/refresh")
        .send({ refreshToken: refresh })
        .expect(200);
      expect(r.body.refreshToken).not.toBe(refresh);
      await request(http).post("/v1/auth/refresh").send({ refreshToken: refresh }).expect(401);
      const r2 = await request(http)
        .post("/v1/auth/refresh")
        .send({ refreshToken: r.body.refreshToken })
        .expect(200);
      refresh = r2.body.refreshToken;
    });

    it("5 wrong PINs lock the account for 15 minutes", async () => {
      for (let i = 0; i < 4; i++) {
        const r = await request(http)
          .post("/v1/auth/guard/login")
          .send({ tenantId, deviceId, pin: "0000" })
          .expect(401);
        expect(r.body.code).toBe("INVALID_CREDENTIALS");
      }
      const locked = await request(http)
        .post("/v1/auth/guard/login")
        .send({ tenantId, deviceId, pin: "0000" })
        .expect(423);
      expect(locked.body.code).toBe("ACCOUNT_LOCKED");
      await request(http)
        .post("/v1/auth/guard/login")
        .send({ tenantId, deviceId, pin: "4826" })
        .expect(423);
    });

    it("a new activation revokes the old phone", async () => {
      await admin.query("update users set locked_until = null, failed_logins = 0 where id = $1", [
        guardId,
      ]);
      const c = await send(owner, "post", `/v1/staff/${guardId}/activation-code`).expect(201);
      const r = await request(http)
        .post("/v1/auth/guard/activate")
        .send({
          code: c.body.code,
          pin: "9157",
          device: { platform: "android", model: "itel A70" },
        })
        .expect(200);
      await request(http)
        .post("/v1/auth/guard/login")
        .send({ tenantId, deviceId, pin: "9157" })
        .expect(401);
      await request(http).post("/v1/auth/refresh").send({ refreshToken: refresh }).expect(401);
      deviceId = r.body.deviceId;
    });
  });

  it("5 wrong passwords lock a web account", async () => {
    for (let i = 0; i < 4; i++) {
      await request(http)
        .post("/v1/auth/login")
        .send({ email: "sup@lionmountain.test", password: "wrong password" })
        .expect(401);
    }
    await request(http)
      .post("/v1/auth/login")
      .send({ email: "sup@lionmountain.test", password: "wrong password" })
      .expect(423);
    await request(http)
      .post("/v1/auth/login")
      .send({ email: "sup@lionmountain.test", password: "supervisor password 1" })
      .expect(423);
  });

  it("unknown emails get the same answer as wrong passwords", async () => {
    const r = await request(http)
      .post("/v1/auth/login")
      .send({ email: "nobody@nowhere.test", password: "whatever 123" })
      .expect(401);
    expect(r.body.code).toBe("INVALID_CREDENTIALS");
  });

  it("owner switches the admin off: their next refresh fails", async () => {
    const users = await get(owner, "/v1/users").expect(200);
    const adminUser = users.body.items.find(
      (u: { email: string }) => u.email === "admin@lionmountain.test",
    );
    await send(owner, "patch", `/v1/users/${adminUser.id}`, { status: "disabled" }).expect(200);
    const r = await request(http)
      .post("/v1/auth/refresh")
      .set("cookie", adminActor.cookie)
      .send({})
      .expect(401);
    expect(r.body.code).toBe("UNAUTHENTICATED");
  });

  it("platform suspends the company: staff read-only, guards blocked; reactivation restores it", async () => {
    await send(platform, "post", `/v1/platform/tenants/${tenantId}/status`, {
      status: "suspended",
      reason: "Unpaid invoice",
    }).expect(200);
    await get(owner, "/v1/company").expect(200);
    const w = await send(owner, "put", "/v1/company/onboarding/strictness", {
      strictness: "maximum",
    }).expect(403);
    expect(w.body.code).toBe("TENANT_SUSPENDED");
    const audit = await get(owner, "/v1/audit?action=company.status").expect(200);
    expect(audit.body.items[0].data).toMatchObject({ to: "suspended", reason: "Unpaid invoice" });
    await send(platform, "post", `/v1/platform/tenants/${tenantId}/status`, {
      status: "active",
      reason: "Paid",
    }).expect(200);
    await send(owner, "put", "/v1/company/onboarding/strictness", { strictness: "maximum" }).expect(
      200,
    );
  });

  it("platform changes the company's monthly message allowance (Phase 7); audited, owners can't", async () => {
    const list = await get(platform, "/v1/platform/tenants").expect(200);
    // New companies start on the trial plan's allowance (Phase 9, D-098).
    expect(list.body.items.find((t: { id: string }) => t.id === tenantId).messageQuotaMonthly).toBe(
      200,
    );
    await send(platform, "post", `/v1/platform/tenants/${tenantId}/message-quota`, {
      messageQuotaMonthly: 2500,
    }).expect(400); // a reason is required
    await send(platform, "post", `/v1/platform/tenants/${tenantId}/message-quota`, {
      messageQuotaMonthly: 2500,
      reason: "Bought the bigger plan",
    }).expect(200);
    const usage = await get(owner, "/v1/alerts/usage").expect(200);
    expect(usage.body.cap).toBe(2500);
    const audit = await get(owner, "/v1/audit?action=company.message_quota").expect(200);
    expect(audit.body.items[0].data).toMatchObject({ from: 200, to: 2500 });
    await send(owner, "post", `/v1/platform/tenants/${tenantId}/message-quota`, {
      messageQuotaMonthly: 99999,
      reason: "trying",
    }).expect((r) => expect([401, 403]).toContain(r.status));
  });

  it("owner MFA sign-in uses a fresh code (replays refused)", async () => {
    const again = new Actor();
    await webLogin(
      again,
      "/v1/auth",
      "owner@lionmountain.test",
      "lion mountain owner 1",
      ownerSecret,
    );
    await get(again, "/v1/auth/me").expect(200);
    const sessions = await get(again, "/v1/auth/sessions").expect(200);
    expect(sessions.body.length).toBeGreaterThanOrEqual(2);
    expect(sessions.body.filter((s: { current: boolean }) => s.current)).toHaveLength(1);
  });

  it("logout ends the session", async () => {
    const r = await send(owner, "post", "/v1/auth/logout").expect(200);
    owner.absorb(r);
    await get(owner, "/v1/auth/me").expect(401);
  });
});
