import { Global, Inject, Module, type OnApplicationShutdown } from "@nestjs/common";
import { createDb, type Db } from "@guardops/db";
import { Redis } from "ioredis";
import type pg from "pg";
import { ENV, type Env, loadEnv } from "../config/env.js";

export const DB = Symbol("DB");
export const PG_POOL = Symbol("PG_POOL");
/** Cross-tenant connection (guardops_platform, BYPASSRLS). Only PlatformDb may inject this. */
export const PLATFORM_DB = Symbol("PLATFORM_DB");
export const PLATFORM_PG_POOL = Symbol("PLATFORM_PG_POOL");
export const REDIS = Symbol("REDIS");

/**
 * Shared infrastructure clients. Connections are lazy so the API still boots (and /health answers)
 * while Postgres/Redis are starting; /ready reports whether they are reachable.
 */
@Global()
@Module({
  providers: [
    { provide: ENV, useFactory: () => loadEnv() },
    {
      provide: "DB_BUNDLE",
      inject: [ENV],
      useFactory: (env: Env) =>
        createDb({ connectionString: env.DATABASE_URL, applicationName: "guardops-api" }),
    },
    { provide: DB, inject: ["DB_BUNDLE"], useFactory: (b: { db: Db }) => b.db },
    { provide: PG_POOL, inject: ["DB_BUNDLE"], useFactory: (b: { pool: pg.Pool }) => b.pool },
    {
      provide: "PLATFORM_DB_BUNDLE",
      inject: [ENV],
      useFactory: (env: Env) =>
        createDb({
          connectionString: env.DATABASE_PLATFORM_URL,
          max: 3,
          applicationName: "guardops-api-platform",
        }),
    },
    { provide: PLATFORM_DB, inject: ["PLATFORM_DB_BUNDLE"], useFactory: (b: { db: Db }) => b.db },
    {
      provide: PLATFORM_PG_POOL,
      inject: ["PLATFORM_DB_BUNDLE"],
      useFactory: (b: { pool: pg.Pool }) => b.pool,
    },
    {
      provide: REDIS,
      inject: [ENV],
      useFactory: (env: Env) =>
        new Redis(env.REDIS_URL, {
          lazyConnect: true,
          maxRetriesPerRequest: 1,
          enableOfflineQueue: false,
        }),
    },
  ],
  exports: [ENV, DB, PG_POOL, PLATFORM_DB, PLATFORM_PG_POOL, REDIS],
})
export class InfraModule implements OnApplicationShutdown {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(PLATFORM_PG_POOL) private readonly platformPool: pg.Pool,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  async onApplicationShutdown(): Promise<void> {
    this.redis.disconnect();
    await Promise.all([this.pool.end(), this.platformPool.end()]);
  }
}
