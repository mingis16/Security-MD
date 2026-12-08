import { Inject, Injectable } from "@nestjs/common";
import { newId, queueOwnerMails, schema, type BillingMail } from "@guardops/db";
import type { ImpersonateInput, ImpersonationInfo } from "@guardops/shared";
import { and, asc, eq, gt, isNull } from "drizzle-orm";
import { AuditService } from "../audit/audit.service.js";
import { makeCompoundToken, parseCompoundToken } from "../auth/crypto/secrets.js";
import type { Principal, RequestCtx, TenantPrincipal } from "../auth/principal.js";
import { TokensService } from "../auth/tokens.service.js";
import { AppProblem } from "../common/problem.filter.js";
import { ENV, type Env } from "../config/env.js";
import { PlatformDb } from "../platform/platform-db.service.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import { BillingMailer } from "./billing-provider.js";

/** The one-time code must be swapped for the session within this time. */
const CODE_TTL_MS = 2 * 60_000;

/**
 * Support "view as company" (spec §12.4, D-103). A platform person gives a reason; the company is
 * shown as its oldest owner sees it, read-only, for at most 60 minutes (default 30), with a banner.
 * Start, every request and the end are in the platform audit log; start and end are also in the
 * company's own audit log, and the owners are emailed.
 */
@Injectable()
export class ImpersonationService {
  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly db: PlatformDb,
    private readonly tenantDb: TenantDb,
    private readonly tokens: TokensService,
    private readonly audit: AuditService,
    private readonly mail: BillingMailer,
  ) {}

  async start(p: Principal, tenantId: string, input: ImpersonateInput, ctx: RequestCtx) {
    const id = newId();
    const { token, secretHash } = makeCompoundToken(tenantId, id);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + input.minutes * 60_000);
    const { mails } = await this.db.run(
      {
        actor: { type: "platform", id: p.userId, name: null },
        action: "platform.impersonation_started",
        targetTenantId: tenantId,
        targetType: "impersonation",
        targetId: id,
        reason: input.reason,
        data: { minutes: input.minutes },
        ctx,
      },
      async (tx) => {
        const [t] = await tx
          .select({ name: schema.tenants.name, status: schema.tenants.status })
          .from(schema.tenants)
          .where(and(eq(schema.tenants.id, tenantId), isNull(schema.tenants.deletedAt)));
        if (!t || t.status === "archived") throw new AppProblem("NOT_FOUND");
        const [owner] = await tx
          .select({ id: schema.users.id })
          .from(schema.users)
          .where(
            and(
              eq(schema.users.tenantId, tenantId),
              eq(schema.users.role, "OWNER"),
              eq(schema.users.status, "active"),
              isNull(schema.users.deletedAt),
            ),
          )
          .orderBy(asc(schema.users.createdAt))
          .limit(1);
        if (!owner) throw new AppProblem("CONFLICT", "This company has no active owner to view as");
        const [me] = await tx
          .select({ name: schema.platformUsers.fullName })
          .from(schema.platformUsers)
          .where(eq(schema.platformUsers.id, p.userId));
        const byName = me?.name ?? "GuardOps support";
        await tx.insert(schema.impersonationSessions).values({
          id,
          tenantId,
          platformUserId: p.userId,
          platformUserName: byName,
          reason: input.reason,
          asUserId: owner.id,
          codeHash: secretHash.toString("hex"),
          startedAt: now,
          expiresAt,
        });
        await this.audit.record(tx, {
          tenantId,
          actor: { type: "platform", id: p.userId, name: byName },
          action: "company.support_view_started",
          targetType: "impersonation",
          targetId: id,
          data: { reason: input.reason, minutes: input.minutes },
          ctx,
        });
        const mails = await queueOwnerMails(
          tx,
          tenantId,
          "support_view",
          `support_view:${id}`,
          `${t.name}: GuardOps support is viewing your account`,
          `Hello,\n\n${byName} from GuardOps support opened a read-only view of ${t.name} at ${now.toISOString().slice(0, 16).replace("T", " ")} UTC for up to ${input.minutes} minutes.\n\nReason: ${input.reason}\n\nSupport cannot change anything in this view. It is recorded in your audit log.`,
        );
        return { mails };
      },
    );
    await this.mail.sendAll(mails as BillingMail[]);
    return {
      id,
      expiresAt: expiresAt.toISOString(),
      // The console opens this in a new tab; the admin web posts the code to /v1/auth/support-view.
      url: `${this.env.ADMIN_WEB_URL.replace(/\/$/, "")}/support-view#${token}`,
    };
  }

  /**
   * Swap the one-time code for a read-only access token (public endpoint). Single use: the code hash
   * is cleared on first use, and it only works for 2 minutes after the start.
   */
  async consume(code: string): Promise<{ accessToken: string; expiresAt: Date }> {
    const parsed = parseCompoundToken(code);
    if (!parsed || parsed.scope === "p") throw new AppProblem("LINK_EXPIRED");
    const tenantId = parsed.scope;
    const s = await this.tenantDb.run(tenantId, async (tx) => {
      const [row] = await tx
        .update(schema.impersonationSessions)
        .set({ codeHash: null })
        .where(
          and(
            eq(schema.impersonationSessions.id, parsed.rowId),
            eq(schema.impersonationSessions.codeHash, parsed.secretHash.toString("hex")),
            isNull(schema.impersonationSessions.endedAt),
            gt(schema.impersonationSessions.expiresAt, new Date()),
            gt(schema.impersonationSessions.startedAt, new Date(Date.now() - CODE_TTL_MS)),
          ),
        )
        .returning();
      return row;
    });
    if (!s) throw new AppProblem("LINK_EXPIRED");
    const ttlS = Math.max(1, Math.floor((s.expiresAt.getTime() - Date.now()) / 1000));
    const accessToken = this.tokens.signAccess(
      {
        kind: "tenant",
        userId: s.asUserId,
        tenantId,
        role: "OWNER",
        sessionId: s.id,
        impersonationId: s.id,
      },
      ttlS,
    );
    return { accessToken, expiresAt: s.expiresAt };
  }

  /** "End" in the banner (the support person) or in the console (any platform person). */
  async end(tenantId: string, id: string, by: "support" | "platform", ctx: RequestCtx) {
    const ended = await this.db.run(
      {
        actor: { type: "platform", id: null, name: by === "support" ? "support view" : "console" },
        action: "platform.impersonation_ended",
        targetTenantId: tenantId,
        targetType: "impersonation",
        targetId: id,
        data: { by },
        ctx,
      },
      async (tx) => {
        const [row] = await tx
          .update(schema.impersonationSessions)
          .set({ endedAt: new Date(), endedBy: by, codeHash: null })
          .where(
            and(
              eq(schema.impersonationSessions.id, id),
              eq(schema.impersonationSessions.tenantId, tenantId),
              isNull(schema.impersonationSessions.endedAt),
            ),
          )
          .returning();
        if (row)
          await this.audit.record(tx, {
            tenantId,
            actor: { type: "platform", id: row.platformUserId, name: row.platformUserName },
            action: "company.support_view_ended",
            targetType: "impersonation",
            targetId: id,
            data: { by },
            ctx,
          });
        return !!row;
      },
    );
    return { ended };
  }

  /** For `/v1/auth/me`: what the banner shows. */
  async info(p: TenantPrincipal): Promise<ImpersonationInfo | null> {
    if (!p.impersonationId) return null;
    const [s] = await this.tenantDb.run(p.tenantId, (tx) =>
      tx
        .select()
        .from(schema.impersonationSessions)
        .where(eq(schema.impersonationSessions.id, p.impersonationId!)),
    );
    if (!s) return null;
    return {
      sessionId: s.id,
      byName: s.platformUserName,
      reason: s.reason,
      expiresAt: s.expiresAt.toISOString(),
    };
  }
}
