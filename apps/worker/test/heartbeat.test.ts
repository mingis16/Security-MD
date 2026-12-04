import "reflect-metadata";
import type { Job } from "bullmq";
import { describe, expect, it } from "vitest";
import { loadWorkerEnv } from "../src/config/env.js";
import { HeartbeatProcessor } from "../src/system/heartbeat.processor.js";

describe("worker", () => {
  it("heartbeat processor reports queue lag", async () => {
    const p = new HeartbeatProcessor();
    const sentAt = new Date(Date.now() - 1500).toISOString();
    const out = await p.process({ id: "1", data: { sentAt } } as Job);
    expect(out.lagMs).toBeGreaterThanOrEqual(1500);
  });

  it("heartbeat processor rejects malformed payloads", async () => {
    const p = new HeartbeatProcessor();
    await expect(p.process({ id: "2", data: { sentAt: "yesterday" } } as Job)).rejects.toThrow();
  });

  it("requires Redis and DB settings", () => {
    expect(() => loadWorkerEnv({})).toThrow(/REDIS_URL/);
  });
});
