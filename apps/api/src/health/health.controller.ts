import { Controller, Get, HttpCode, Inject, Res } from "@nestjs/common";
import { ApiOkResponse, ApiServiceUnavailableResponse, ApiTags } from "@nestjs/swagger";
import type { FastifyReply } from "fastify";
import { Redis } from "ioredis";
import type pg from "pg";
import { ENV, type Env } from "../config/env.js";
import { PG_POOL, REDIS } from "../infra/infra.module.js";
import { Public } from "../auth/principal.js";

type CheckResult = { ok: boolean; ms: number; error?: string };

async function timed(fn: () => Promise<unknown>, timeoutMs = 2000): Promise<CheckResult> {
  const start = performance.now();
  try {
    await Promise.race([
      fn(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), timeoutMs)),
    ]);
    return { ok: true, ms: Math.round(performance.now() - start) };
  } catch (err) {
    return { ok: false, ms: Math.round(performance.now() - start), error: (err as Error).message };
  }
}

@ApiTags("health")
@Public()
@Controller()
export class HealthController {
  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  /** Liveness: the process is up. Never touches dependencies (so orchestrators don't restart-loop). */
  @Get("health")
  @HttpCode(200)
  @ApiOkResponse({ description: "Process is alive" })
  health() {
    return { status: "ok", app: this.env.APP_NAME, time: new Date().toISOString() };
  }

  /** Readiness: Postgres and Redis are reachable. 503 if not, so load balancers stop sending traffic. */
  @Get("ready")
  @ApiOkResponse({ description: "Ready to serve traffic" })
  @ApiServiceUnavailableResponse({ description: "A dependency is down" })
  async ready(@Res({ passthrough: true }) reply: FastifyReply) {
    const [database, redis] = await Promise.all([
      timed(() => this.pool.query("select 1")),
      timed(async () => {
        if (this.redis.status === "wait") await this.redis.connect();
        await this.redis.ping();
      }),
    ]);
    const ok = database.ok && redis.ok;
    void reply.status(ok ? 200 : 503);
    return { status: ok ? "ready" : "not_ready", checks: { database, redis } };
  }
}
