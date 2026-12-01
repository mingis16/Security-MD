import "reflect-metadata";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/bootstrap";
import { PG_POOL, REDIS } from "../src/infra/infra.module";

/**
 * API e2e (Supertest). Postgres/Redis are replaced with in-memory fakes so these run anywhere;
 * real connectivity is covered by the DB integration suite and the manual checklist.
 */
describe("API foundation", () => {
  let app: NestFastifyApplication;
  let dbUp = true;

  beforeAll(async () => {
    process.env.NODE_ENV = "test";
    process.env.DATABASE_URL = "postgres://x:y@127.0.0.1:1/none";
    process.env.REDIS_URL = "redis://127.0.0.1:1";
    process.env.LOG_LEVEL = "fatal";
    app = await createApp({ bufferLogs: false });
    const pool = app.get(PG_POOL) as { query: unknown; end: unknown };
    pool.query = async () => {
      if (!dbUp) throw new Error("connection refused");
      return { rows: [{ "?column?": 1 }] };
    };
    pool.end = async () => undefined;
    const redis = app.get(REDIS) as { status: string; ping: unknown; disconnect: unknown };
    redis.status = "ready";
    redis.ping = async () => "PONG";
    redis.disconnect = () => undefined;
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async () => {
    await app?.close();
  });

  it("GET /health → 200 with app name and a request id header", async () => {
    const res = await request(app.getHttpServer()).get("/health").expect(200);
    expect(res.body).toMatchObject({ status: "ok", app: expect.any(String) });
    expect(res.headers["x-request-id"]).toMatch(/.{8,}/);
  });

  it("echoes a sane incoming X-Request-Id", async () => {
    const res = await request(app.getHttpServer()).get("/health").set("x-request-id", "lb-req-12345678");
    expect(res.headers["x-request-id"]).toBe("lb-req-12345678");
  });

  it("GET /ready → 200 when dependencies answer, 503 when the database is down", async () => {
    dbUp = true;
    const ok = await request(app.getHttpServer()).get("/ready").expect(200);
    expect(ok.body.checks.database.ok).toBe(true);
    dbUp = false;
    const down = await request(app.getHttpServer()).get("/ready").expect(503);
    expect(down.body).toMatchObject({ status: "not_ready", checks: { database: { ok: false } } });
    dbUp = true;
  });

  it("validation errors are problem+json with plain-words field errors", async () => {
    const res = await request(app.getHttpServer()).post("/v1/dev/echo").send({ name: "A" }).expect(400);
    expect(res.headers["content-type"]).toContain("application/problem+json");
    expect(res.body).toMatchObject({ code: "VALIDATION_FAILED", status: 400, requestId: expect.any(String) });
    expect(res.body.errors).toContainEqual(
      expect.objectContaining({ path: "phone", message: "Please fill this in" }),
    );
  });

  it("unexpected errors never leak internals or stack traces", async () => {
    const res = await request(app.getHttpServer()).get("/v1/dev/boom").expect(500);
    expect(res.body.code).toBe("INTERNAL");
    expect(JSON.stringify(res.body)).not.toMatch(/secret internal detail|at .*\.ts/);
  });

  it("domain problems map to their status", async () => {
    const res = await request(app.getHttpServer()).get("/v1/dev/suspended").expect(403);
    expect(res.body).toMatchObject({ code: "TENANT_SUSPENDED", title: "Your company account is paused" });
  });

  it("unknown routes are problem+json 404", async () => {
    const res = await request(app.getHttpServer()).get("/nope").expect(404);
    expect(res.body.code).toBe("NOT_FOUND");
  });

  it("sets security headers (helmet)", async () => {
    const res = await request(app.getHttpServer()).get("/health");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("serves the OpenAPI document", async () => {
    const res = await request(app.getHttpServer()).get("/docs/openapi.json").expect(200);
    expect(res.body.paths).toHaveProperty("/ready");
  });
});
