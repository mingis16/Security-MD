import { Inject, Injectable, Logger } from "@nestjs/common";
import type { Redis } from "ioredis";
import { AppProblem } from "../common/problem.filter.js";
import { ENV, type Env } from "../config/env.js";
import { REDIS } from "../infra/infra.module.js";

/**
 * Fixed-window rate limit in Redis for sign-in endpoints (spec §15/§16), on top of the per-account
 * lockout stored in the database. If Redis is down we allow the request (and log it): the account
 * lockout still protects passwords and PINs, and staff can keep working.
 */
@Injectable()
export class RateLimitService {
  private readonly logger = new Logger("RateLimit");

  private readonly off: boolean;

  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(ENV) env: Env,
  ) {
    // Development only (the env check refuses it in production): the simulator signs in 1,000 phones.
    this.off = env.RATE_LIMITS === "off";
    if (this.off)
      this.logger.warn("Sign-in rate limits are OFF (RATE_LIMITS=off, development only)");
  }

  async hit(bucket: string, key: string | null, limit: number, windowS = 60): Promise<void> {
    if (this.off) return;
    const k = `rl:${bucket}:${key ?? "unknown"}`;
    let count: number;
    try {
      count = await this.redis.incr(k);
      if (count === 1) await this.redis.expire(k, windowS);
    } catch (err) {
      this.logger.warn(
        { err: (err as Error).message, bucket },
        "rate limiter unavailable; allowing request",
      );
      return;
    }
    if (count > limit) throw new AppProblem("RATE_LIMITED");
  }
}
