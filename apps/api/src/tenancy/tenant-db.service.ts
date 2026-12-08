import { Inject, Injectable } from "@nestjs/common";
import { type Db, schema, type Tx, withTenant } from "@guardops/db";
import type { SuspendedFor, TenantStatus } from "@guardops/shared";
import { and, eq, gt, isNull } from "drizzle-orm";
import { DB } from "../infra/infra.module.js";

const STATUS_TTL_MS = 15_000;

/**
 * The ONLY way request code touches tenant data (spec §7): every call runs in a transaction with
 * `SET LOCAL app.tenant_id`, so Postgres row-level security exposes that tenant's rows and nothing else.
 */
@Injectable()
export class TenantDb {
  private readonly statusCache = new Map<
    string,
    { status: TenantStatus | null; suspendedFor: SuspendedFor; at: number }
  >();

  constructor(@Inject(DB) private readonly db: Db) {}

  run<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return withTenant(this.db, tenantId, fn);
  }

  /**
   * Company status for the auth guard (suspended = read-only, archived = no access). Cached for 15 s per
   * API process, so a suspension takes effect within 15 s without a DB hit on every request.
   */
  async status(tenantId: string): Promise<TenantStatus | null> {
    return (await this.access(tenantId)).status;
  }

  /**
   * Status plus why a pause happened: paused for non-payment keeps guards working (D-101), a manual
   * pause blocks them too (spec §7).
   */
  async access(
    tenantId: string,
  ): Promise<{ status: TenantStatus | null; suspendedFor: SuspendedFor }> {
    const hit = this.statusCache.get(tenantId);
    if (hit && Date.now() - hit.at < STATUS_TTL_MS)
      return { status: hit.status, suspendedFor: hit.suspendedFor };
    const rows = await this.run(tenantId, (tx) =>
      tx
        .select({ status: schema.tenants.status, suspendedFor: schema.tenants.suspendedFor })
        .from(schema.tenants)
        .where(eq(schema.tenants.id, tenantId)),
    );
    const status = rows[0]?.status ?? null;
    const suspendedFor = rows[0]?.suspendedFor ?? null;
    this.statusCache.set(tenantId, { status, suspendedFor, at: Date.now() });
    if (this.statusCache.size > 10_000) this.statusCache.clear();
    return { status, suspendedFor };
  }

  /** Is this support view still open (not ended, not expired)? Checked on every request. */
  async impersonationOpen(
    tenantId: string,
    id: string,
  ): Promise<{ platformUserId: string; platformUserName: string } | null> {
    const rows = await this.run(tenantId, (tx) =>
      tx
        .select({
          platformUserId: schema.impersonationSessions.platformUserId,
          platformUserName: schema.impersonationSessions.platformUserName,
        })
        .from(schema.impersonationSessions)
        .where(
          and(
            eq(schema.impersonationSessions.id, id),
            isNull(schema.impersonationSessions.endedAt),
            gt(schema.impersonationSessions.expiresAt, new Date()),
          ),
        ),
    );
    return rows[0] ?? null;
  }

  forgetStatus(tenantId: string): void {
    this.statusCache.delete(tenantId);
  }
}
