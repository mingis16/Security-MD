import { Inject, Injectable, Logger } from "@nestjs/common";
import { type Db, newId, schema, type Tx } from "@guardops/db";
import type { RequestCtx } from "../auth/principal.js";
import { redact } from "../audit/audit.service.js";
import { PLATFORM_DB } from "../infra/infra.module.js";

export interface PlatformActor {
  type: "platform" | "system";
  id: string | null;
  name: string | null;
}

export interface PlatformAuditInfo {
  actor: PlatformActor;
  action: string;
  targetTenantId?: string | null;
  targetType?: string;
  targetId?: string | null;
  reason?: string | null;
  data?: Record<string, unknown>;
  ctx?: RequestCtx;
}

/**
 * Cross-tenant database access (spec §7). Uses the separate `guardops_platform` role and is the only
 * code path allowed to: every call writes a platform_audit_logs row in the same transaction.
 */
@Injectable()
export class PlatformDb {
  private readonly logger = new Logger("PlatformDb");

  constructor(@Inject(PLATFORM_DB) private readonly db: Db) {}

  async run<T>(audit: PlatformAuditInfo, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      const result = await fn(tx);
      await this.audit(tx, audit);
      this.logger.log(
        { action: audit.action, actor: audit.actor.id, tenant: audit.targetTenantId },
        "platform access",
      );
      return result;
    });
  }

  /** Sign-in steps read platform_users before anyone is known; those are audited by the auth service. */
  runUnaudited<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.transaction(fn);
  }

  async audit(tx: Tx, a: PlatformAuditInfo): Promise<void> {
    await tx.insert(schema.platformAuditLogs).values({
      id: newId(),
      actorType: a.actor.type,
      actorId: a.actor.id,
      actorName: a.actor.name,
      action: a.action,
      targetTenantId: a.targetTenantId ?? null,
      targetType: a.targetType ?? null,
      targetId: a.targetId ?? null,
      reason: a.reason ?? null,
      requestId: a.ctx?.requestId ?? null,
      ip: a.ctx?.ip ?? null,
      data: (redact(a.data ?? {}) as Record<string, unknown>) ?? {},
    });
  }
}
