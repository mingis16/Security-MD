import { describe, expect, it } from "vitest";
import {
  buildEnvelope,
  createErrorReporter,
  parseSentryDsn,
  parseStack,
  pinoErrorHook,
} from "../src/error-report";

/** Error tracking without an SDK (DECISIONS D-109). */

const DSN = "https://abc123@o9.ingest.sentry.io/4567";

function fakeFetch() {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe("DSN", () => {
  it("reads Sentry and self-hosted DSNs", () => {
    expect(parseSentryDsn(DSN)).toEqual({
      endpoint: "https://o9.ingest.sentry.io/api/4567/envelope/",
      publicKey: "abc123",
      dsn: DSN,
    });
    expect(parseSentryDsn("https://k@errors.example.com/glitch/12")?.endpoint).toBe(
      "https://errors.example.com/glitch/api/12/envelope/",
    );
  });
  it("refuses things that are not DSNs", () => {
    for (const bad of [
      "",
      undefined,
      "nonsense",
      "https://o9.ingest.sentry.io/4567",
      "ftp://k@h/1",
    ])
      expect(parseSentryDsn(bad)).toBeNull();
  });
});

describe("envelope", () => {
  it("has the 3 lines Sentry expects, with the error and tags, and no machine name", () => {
    const err = new Error("pay close failed");
    const { eventId, body } = buildEnvelope(
      parseSentryDsn(DSN)!,
      err,
      { tags: { tenant_id: "t1", request_id: undefined }, message: "close pay" },
      { service: "api", environment: "production", release: "abc", now: new Date(0) },
    );
    const [head, item, event] = body.split("\n").map((l) => JSON.parse(l));
    expect(head).toEqual({ event_id: eventId, sent_at: "1970-01-01T00:00:00.000Z", dsn: DSN });
    expect(item).toEqual({ type: "event" });
    expect(event).toMatchObject({
      event_id: eventId,
      level: "error",
      environment: "production",
      release: "abc",
      server_name: "api",
      tags: { service: "api", tenant_id: "t1" },
      message: { formatted: "close pay" },
      exception: { values: [{ type: "Error", value: "pay close failed" }] },
    });
    expect(event.tags.request_id).toBeUndefined();
    expect(event.exception.values[0].stacktrace.frames.length).toBeGreaterThan(0);
  });

  it("stack frames are oldest first and mark library code", () => {
    const frames = parseStack(
      [
        "Error: x",
        "    at close (/app/dist/pay.js:10:5)",
        "    at run (/app/node_modules/bullmq/worker.js:3:1)",
        "    at node:internal/process/task_queues:95:5",
      ].join("\n"),
    );
    expect(frames.map((f) => f.function ?? f.filename)).toEqual([
      "node:internal/process/task_queues",
      "run",
      "close",
    ]);
    expect(frames[2]).toEqual({
      function: "close",
      filename: "/app/dist/pay.js",
      lineno: 10,
      colno: 5,
      in_app: true,
    });
    expect(frames[1]!.in_app).toBe(false);
  });
});

describe("reporter", () => {
  it("does nothing without a DSN", async () => {
    const { f, calls } = fakeFetch();
    const r = createErrorReporter({ service: "api", environment: "dev", fetch: f });
    expect(r.enabled).toBe(false);
    expect(r.capture(new Error("x"))).toBeNull();
    await r.flush();
    expect(calls).toHaveLength(0);
  });

  it("posts with the key header, and caps errors per minute", async () => {
    const { f, calls } = fakeFetch();
    let t = 0;
    const r = createErrorReporter({
      dsn: DSN,
      service: "worker",
      environment: "production",
      perMinute: 2,
      fetch: f,
      now: () => t,
    });
    expect(r.capture(new Error("a"))).toMatch(/^[0-9a-f]{32}$/);
    r.capture("b");
    expect(r.capture(new Error("c"))).toBeNull(); // over the cap
    t = 61_000;
    r.capture({ message: "d" });
    await r.flush();
    expect(calls).toHaveLength(3);
    expect(calls[0]!.url).toBe("https://o9.ingest.sentry.io/api/4567/envelope/");
    expect((calls[0]!.init.headers as Record<string, string>)["x-sentry-auth"]).toContain(
      "sentry_key=abc123",
    );
  });

  it("never throws, even if sending fails", async () => {
    const r = createErrorReporter({
      dsn: DSN,
      service: "api",
      environment: "x",
      fetch: (async () => {
        throw new Error("offline");
      }) as unknown as typeof fetch,
    });
    expect(() => r.capture(new Error("x"))).not.toThrow();
    await expect(r.flush()).resolves.toBeUndefined();
  });
});

describe("logger hook", () => {
  it("captures error lines (not info, not pino-http's request lines) and still logs", () => {
    const captured: { err: unknown; ctx: unknown }[] = [];
    const reporter = {
      enabled: true,
      capture: (err: unknown, ctx?: unknown) => (captured.push({ err, ctx }), "id"),
      flush: async () => undefined,
    };
    const logged: unknown[][] = [];
    const method = (...a: unknown[]) => void logged.push(a);
    const hook = pinoErrorHook(reporter, "worker");

    hook.call(null, [{ tenantId: "t1", err: "boom" }, "alert tick failed"], method, 50);
    hook.call(null, ["just info"], method, 30);
    hook.call(null, [{ err: new Error("500") }, "request errored"], method, 50);
    const e = new Error("thrown");
    hook.call(null, [e], method, 60);

    expect(logged).toHaveLength(4);
    expect(captured).toHaveLength(2);
    expect((captured[0]!.err as Error).message).toBe("boom");
    expect(captured[0]!.ctx).toMatchObject({
      message: "alert tick failed",
      tags: { service: "worker", tenant_id: "t1" },
    });
    expect(captured[1]!.err).toBe(e);
  });
});
