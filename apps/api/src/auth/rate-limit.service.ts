import { Inject, Injectable, Logger } from "@nestjs/common";
import type { Redis } from "ioredis";
import { AppProblem } from "../common/problem.filter.js";
import { REDIS } from "../infra/infra.module.js";

/**
 * Fixed-window rate limit in Redis for sign-in endpoints (spec §15/§16), on top of the per-account
 * lockout stored in the database. If Redis is down we allow the request (and log it): the account
 * lockout still protects passwords and PINs, and staff can keep working.
 */
@Injectable()
export class RateLimitService {
  private readonly logger = new Logger("RateLimit");

  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  async hit(bucket: string, key: string | null, limit: number, windowS = 60): Promise<void> {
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
