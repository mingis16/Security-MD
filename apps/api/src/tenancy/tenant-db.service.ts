import { Inject, Injectable } from "@nestjs/common";
import { type Db, schema, type Tx, withTenant } from "@guardops/db";
import type { TenantStatus } from "@guardops/shared";
import { eq } from "drizzle-orm";
import { DB } from "../infra/infra.module.js";

const STATUS_TTL_MS = 15_000;

/**
 * The ONLY way request code touches tenant data (spec §7): every call runs in a transaction with
 * `SET LOCAL app.tenant_id`, so Postgres row-level security exposes that tenant's rows and nothing else.
 */
@Injectable()
export class TenantDb {
  private readonly statusCache = new Map<string, { status: TenantStatus | null; at: number }>();

  constructor(@Inject(DB) private readonly db: Db) {}

  run<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, tenantId, fn);
  }

  /**
   * Company status for the auth guard (suspended = read-only, archived = no access). Cached for 15 s per
   * API process, so a suspension takes effect within 15 s without a DB hit on every request.
   */
  async status(tenantId: string): Promise<TenantStatus | null> {
    const hit = this.statusCache.get(tenantId);
    if (hit && Date.now() - hit.at < STATUS_TTL_MS) return hit.status;
    const rows = await this.run(tenantId, (tx) =>
      tx
        .select({ status: schema.tenants.status })
        .from(schema.tenants)
        .where(eq(schema.tenants.id, tenantId)),
    );
    const status = rows[0]?.status ?? null;
    this.statusCache.set(tenantId, { status, at: Date.now() });
    if (this.statusCache.size > 10_000) this.statusCache.clear();
    return status;
  }

  forgetStatus(tenantId: string): void {
    this.statusCache.delete(tenantId);
  }
}
