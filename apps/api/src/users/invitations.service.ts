import { Inject, Injectable, Logger } from "@nestjs/common";
import { newId, schema, type Tx } from "@guardops/db";
import type { InvitableRole } from "@guardops/shared";
import { and, eq, isNull } from "drizzle-orm";
import { AuditService } from "../audit/audit.service.js";
import { AuthService } from "../auth/auth.service.js";
import { hashSecret } from "../auth/crypto/passwords.js";
import { makeCompoundToken, parseCompoundToken, safeEqual } from "../auth/crypto/secrets.js";
import type { RequestCtx } from "../auth/principal.js";
import { AppProblem } from "../common/problem.filter.js";
import { ENV, type Env } from "../config/env.js";
import { Mailer } from "../mail/mailer.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";

export const INVITE_TTL_DAYS = 7;

export interface CreatedInvite {
  id: string;
  token: string;
  email: string;
  fullName: string;
  role: InvitableRole;
  expiresAt: Date;
}

const ROLE_WORDS: Record<InvitableRole, string> = {
  OWNER: "Owner",
  ADMIN: "Admin",
  OPS_MANAGER: "Operations manager",
  SUPERVISOR: "Supervisor",
  PAYROLL: "Payroll",
  CLIENT_VIEWER: "Client (view only)",
};

/**
 * Email invitations for web users (spec §12.5 "invite an admin"). The link carries
 * `<tenantId>.<inviteId>.<secret>` in the URL fragment (#…), which browsers never send to servers or
 * put in Referer headers. Only sha256(secret) is stored. Links work for 7 days, once.
 */
@Injectable()
export class InvitationsService {
  private readonly logger = new Logger("Invitations");

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly tenantDb: TenantDb,
    private readonly auth: AuthService,
    private readonly audit: AuditService,
    private readonly mailer: Mailer,
  ) {}

  /** One email = one account across the whole platform (DECISIONS D-012). */
  async assertEmailFree(email: string): Promise<void> {
    if (await this.auth.findTenantByEmail(email)) {
      throw new AppProblem("CONFLICT", "This email already has an account");
    }
  }

  /** Works inside either a tenant transaction or the platform (cross-tenant) transaction. */
  async createInTx(
    tx: Tx,
    a: {
      tenantId: string;
      email: string;
      fullName: string;
      role: InvitableRole;
      invitedBy: string | null;
      byPlatform: boolean;
      clientId?: string | null;
    },
  ): Promise<CreatedInvite> {
    const id = newId();
    const { token, secretHash } = makeCompoundToken(a.tenantId, id);
    const expiresAt = new Date(Date.now() + INVITE_TTL_DAYS * 86_400_000);
    // An older open invite to the same email is replaced by this one.
    await tx
      .update(schema.invitations)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(schema.invitations.tenantId, a.tenantId),
          eq(schema.invitations.email, a.email),
          isNull(schema.invitations.acceptedAt),
          isNull(schema.invitations.revokedAt),
        ),
      );
    await tx.insert(schema.invitations).values({
      id,
      tenantId: a.tenantId,
      email: a.email,
      fullName: a.fullName,
      role: a.role,
      tokenHash: secretHash,
      invitedBy: a.invitedBy,
      invitedByPlatform: a.byPlatform,
      expiresAt,
      clientId: a.role === "CLIENT_VIEWER" ? (a.clientId ?? null) : null,
    });
    return { id, token, email: a.email, fullName: a.fullName, role: a.role, expiresAt };
  }

  link(token: string): string {
    return `${this.env.ADMIN_WEB_URL.replace(/\/$/, "")}/invite#${token}`;
  }

  /** Sent after the transaction commits. A failed email doesn't undo the invite: it can be re-sent. */
  async sendEmail(inv: CreatedInvite, companyName: string): Promise<boolean> {
    const app = this.env.APP_NAME;
    const text = [
      `Hello ${inv.fullName},`,
      "",
      `${companyName} has invited you to use ${app} as: ${ROLE_WORDS[inv.role]}.`,
      "",
      "Open this link to join:",
      this.link(inv.token),
      "",
      `The link works for ${INVITE_TTL_DAYS} days and only once.`,
      "If you did not expect this email, you can ignore it.",
    ].join("\n");
    try {
      await this.mailer.send({
        to: inv.email,
        subject: `${companyName} invited you to ${app}`,
        text,
      });
      return true;
    } catch (err) {
      this.logger.error({ err: (err as Error).message, inviteId: inv.id }, "invite email failed");
      return false;
    }
  }

  private async findOpen(token: string) {
    const parsed = parseCompoundToken(token);
    if (!parsed || parsed.scope === "p") throw new AppProblem("LINK_EXPIRED");
    const tenantId = parsed.scope;
    const found = await this.tenantDb.run(tenantId, async (tx) => {
      const [row] = await tx
        .select({
          i: schema.invitations,
          companyName: schema.tenants.name,
          status: schema.tenants.status,
        })
        .from(schema.invitations)
        .innerJoin(schema.tenants, eq(schema.tenants.id, schema.invitations.tenantId))
        .where(eq(schema.invitations.id, parsed.rowId));
      return row ?? null;
    });
    if (
      !found ||
      !safeEqual(found.i.tokenHash, parsed.secretHash) ||
      found.i.acceptedAt ||
      found.i.revokedAt ||
      found.i.expiresAt < new Date() ||
      found.status === "archived"
    ) {
      throw new AppProblem("LINK_EXPIRED");
    }
    return { tenantId, ...found };
  }

  async preview(token: string) {
    const { i, companyName } = await this.findOpen(token);
    return { companyName, email: i.email, fullName: i.fullName, role: i.role };
  }

  /** The invited person picks their name and password; the account is created and the link is used up. */
  async accept(
    token: string,
    fullName: string,
    password: string,
    ctx: RequestCtx,
  ): Promise<{ email: string }> {
    const { tenantId, i } = await this.findOpen(token);
    await this.assertEmailFree(i.email);
    const passwordHash = await hashSecret(password);
    const userId = newId();
    try {
      await this.tenantDb.run(tenantId, async (tx) => {
        // Re-check inside the transaction so a double click can't create two accounts.
        const used = await tx
          .update(schema.invitations)
          .set({ acceptedAt: new Date(), acceptedUserId: userId })
          .where(
            and(
              eq(schema.invitations.id, i.id),
              isNull(schema.invitations.acceptedAt),
              isNull(schema.invitations.revokedAt),
            ),
          )
          .returning({ id: schema.invitations.id });
        if (used.length === 0) throw new AppProblem("LINK_EXPIRED");
        await tx.insert(schema.users).values({
          id: userId,
          tenantId,
          role: i.role,
          fullName,
          email: i.email,
          passwordHash,
          status: "active",
          clientId: i.role === "CLIENT_VIEWER" ? i.clientId : null,
        });
        await tx.insert(schema.authLookups).values({
          kind: "email",
          keyHash: this.auth.dataCrypto.lookupHash("email", i.email),
          tenantId,
          userId,
        });
        await this.audit.record(tx, {
          tenantId,
          actor: { type: "user", id: userId, name: fullName },
          action: "user.joined",
          targetType: "user",
          targetId: userId,
          data: { role: i.role, invitationId: i.id, email: i.email },
          ctx,
        });
      });
    } catch (err) {
      if ((err as { code?: string }).code === "23505") {
        throw new AppProblem("CONFLICT", "This email already has an account");
      }
      throw err;
    }
    return { email: i.email };
  }
}
