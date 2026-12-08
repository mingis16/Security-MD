import { describe, expect, it } from "vitest";
import { loadEnv } from "../src/config/env.js";

describe("env config", () => {
  const base = {
    DATABASE_URL: "postgres://a:b@localhost:5432/db",
    DATABASE_PLATFORM_URL: "postgres://p:q@localhost:5432/db",
    REDIS_URL: "redis://localhost:6379",
    AUTH_JWT_SECRET: "a".repeat(40),
    AUTH_DATA_KEY: "b".repeat(40),
  };

  it("applies defaults", () => {
    const env = loadEnv(base);
    expect(env.API_PORT).toBe(4000);
    expect(env.APP_NAME).toBe("GuardOps");
    expect(env.CORS_ORIGINS).toEqual(["http://localhost:3000"]);
    expect(env.MAIL_PROVIDER).toBe("console");
    expect(env.COOKIE_SECURE).toBe(false);
  });

  it("APP_NAME rebrands without code changes", () => {
    expect(loadEnv({ ...base, APP_NAME: "SecureWatch" }).APP_NAME).toBe("SecureWatch");
  });

  it("explains missing settings in plain terms", () => {
    expect(() => loadEnv({})).toThrow(/DATABASE_URL[\s\S]*See \.env\.example/);
  });

  it("requires long auth secrets", () => {
    expect(() => loadEnv({ ...base, AUTH_JWT_SECRET: "short" })).toThrow(/AUTH_JWT_SECRET/);
  });

  it("production refuses development secrets and turns secure cookies on", () => {
    expect(() =>
      loadEnv({
        ...base,
        NODE_ENV: "production",
        AUTH_JWT_SECRET: "dev-jwt-secret-change-me-0123456789abcdef",
      }),
    ).toThrow(/AUTH_JWT_SECRET/);
    expect(() =>
      loadEnv({ ...base, NODE_ENV: "production", AUTH_DATA_KEY: base.AUTH_JWT_SECRET }),
    ).toThrow(/AUTH_DATA_KEY/);
    expect(loadEnv({ ...base, NODE_ENV: "production" }).COOKIE_SECURE).toBe(true);
  });

  it("sign-in rate limits can be switched off for the simulator, never in production", () => {
    expect(loadEnv(base).RATE_LIMITS).toBe("on");
    expect(loadEnv({ ...base, RATE_LIMITS: "off" }).RATE_LIMITS).toBe("off");
    expect(() => loadEnv({ ...base, NODE_ENV: "production", RATE_LIMITS: "off" })).toThrow(
      /RATE_LIMITS/,
    );
  });

  it("trusts exactly the configured number of proxies in front of the API", () => {
    expect(loadEnv(base).TRUST_PROXY_HOPS).toBe(1);
    expect(loadEnv({ ...base, TRUST_PROXY_HOPS: "0" }).TRUST_PROXY_HOPS).toBe(0);
    expect(loadEnv({ ...base, TRUST_PROXY_HOPS: "2" }).TRUST_PROXY_HOPS).toBe(2);
    expect(() => loadEnv({ ...base, TRUST_PROXY_HOPS: "-1" })).toThrow(/TRUST_PROXY_HOPS/);
    expect(() => loadEnv({ ...base, TRUST_PROXY_HOPS: "9" })).toThrow(/TRUST_PROXY_HOPS/);
  });

  it("API reference pages are off in production unless switched on", () => {
    expect(loadEnv(base).API_DOCS).toBe("on");
    expect(loadEnv({ ...base, NODE_ENV: "production" }).API_DOCS).toBe("off");
    expect(loadEnv({ ...base, NODE_ENV: "production", API_DOCS: "on" }).API_DOCS).toBe("on");
  });

  it("SMTP needs a host", () => {
    expect(() => loadEnv({ ...base, MAIL_PROVIDER: "smtp" })).toThrow(/SMTP_HOST/);
  });
});
