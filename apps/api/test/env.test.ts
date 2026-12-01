import { describe, expect, it } from "vitest";
import { loadEnv } from "../src/config/env";

describe("env config", () => {
  const base = { DATABASE_URL: "postgres://a:b@localhost:5432/db", REDIS_URL: "redis://localhost:6379" };

  it("applies defaults", () => {
    const env = loadEnv(base);
    expect(env.API_PORT).toBe(4000);
    expect(env.APP_NAME).toBe("GuardOps");
    expect(env.CORS_ORIGINS).toEqual(["http://localhost:3000"]);
  });

  it("APP_NAME rebrands without code changes", () => {
    expect(loadEnv({ ...base, APP_NAME: "SecureWatch" }).APP_NAME).toBe("SecureWatch");
  });

  it("explains missing settings in plain terms", () => {
    expect(() => loadEnv({})).toThrow(/DATABASE_URL[\s\S]*See \.env\.example/);
  });
});
