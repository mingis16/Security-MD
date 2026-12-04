import { Injectable, type OnApplicationShutdown } from "@nestjs/common";
import { createDb, type Db } from "@guardops/db";
import { loadWorkerEnv } from "../config/env.js";

/**
 * The two database connections the worker uses (spec §7):
 * - `app`: the normal role, RLS on. Every tenant job runs through withTenant.
 * - `platform`: cross-tenant role, only for finding which companies have work. Every use is audited.
 */
@Injectable()
export class Databases implements OnApplicationShutdown {
  readonly app: Db;
  readonly platform: Db;
  private readonly pools: { end(): Promise<void> }[];

  constructor() {
    const env = loadWorkerEnv();
    const app = createDb({
      connectionString: env.DATABASE_URL,
      max: env.WORKER_CONCURRENCY + 2,
      applicationName: "guardops-worker",
    });
    const platform = createDb({
      connectionString: env.DATABASE_PLATFORM_URL,
      max: 2,
      applicationName: "guardops-worker-platform",
    });
    this.app = app.db;
    this.platform = platform.db;
    this.pools = [app.pool, platform.pool];
  }

  async onApplicationShutdown(): Promise<void> {
    await Promise.all(this.pools.map((p) => p.end()));
  }
}
