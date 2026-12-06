import type { Provider } from "@nestjs/common";
import { Redis } from "ioredis";
import { ENV, type Env } from "../config/env.js";

/**
 * Redis connection for live tracking: the point stream, the latest-position hash, the presence due
 * index and the Socket.IO adapter. Unlike the shared REDIS client (rate limits, which may skip Redis),
 * commands here wait for the connection: a lost point batch is answered with an error so the phone
 * keeps it and sends it again.
 */
export const LIVE_REDIS = Symbol("LIVE_REDIS");

export const liveRedisProvider: Provider = {
  provide: LIVE_REDIS,
  inject: [ENV],
  useFactory: (env: Env) =>
    new Redis(env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 2 }),
};
