import { Injectable } from "@nestjs/common";
import { schema } from "@guardops/db";
import { canAssignRole, type InviteRequest, TENANT_ROLES, type TenantRole } from "@guardops/shared";
import { and, asc, count, desc, eq, gt, ilike, isNull, ne, or, type SQL } from "drizzle-orm";
import { z } from "zod";
import { AuditService } from "../audit/audit.service.js";
import type { RequestCtx, TenantPrincipal } from "../auth/principal.js";
import { SessionsService } from "../auth/sessions.service.js";
import { requireFeature } from "../billing/plan-gate.js";
import { AppProblem } from "../common/problem.filter.js";
import { fieldError } from "../common/validation.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import { InvitationsService } from "./invitations.service.js";

export const ListUsersQuery = z.object({
  kind: z.enum(["web", "guards", "all"]).default("web"),
  q: z.string().trim().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

export const UpdateUserRequest = z
  .object({
    role: z.enum(TENANT_ROLES).optional(),
    status: z.enum(["active", "disabled"]).optional(),
  })
  .refine((v) => v.role !== undefined || v.status !== undefined, { message: "Nothing to change" });

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/** Users & roles (Settings): list people, invite, change roles, switch accounts off. */
@Injectable()
export class UsersService {
  constructor(
    private readonly tenantDb: TenantDb,
    private readonly invitations: InvitationsService,
    private readonly sessions: SessionsService,
    private readonly audit: AuditService,
  ) {}

  async list(p: TenantPrincipal, query: z.infer<typeof ListUsersQuery>) {
    const u = schema.users;
    const conds: SQL[] = [isNull(u.deletedAt)];
    if (query.kind === "web") conds.push(ne(u.role, "GUARD"));
    if (query.kind === "guards") conds.push(eq(u.role, "GUARD"));
    if (query.q) {
      const like = `%${escapeLike(query.q)}%`;
      conds.push(
        or(
          ilike(u.fullName, like),
          ilike(u.email, like),
          ilike(u.phone, like),
          ilike(u.badgeNumber, like),
        )!,
      );
    }
    const where = and(...conds);
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const [total] = await tx.select({ n: count() }).from(u).where(where);
      const items = await tx
        .select({
          id: u.id,
          fullName: u.fullName,
          email: u.email,
          phone: u.phone,
          badgeNumber: u.badgeNumber,
          role: u.role,
          status: u.status,
          mfaEnabledAt: u.mfaEnabledAt,
          dailyReportOffAt: u.dailyReportOffAt,
          lastLoginAt: u.lastLoginAt,
          createdAt: u.createdAt,
        })
        .from(u)
        .where(where)
        .orderBy(asc(u.fullName), asc(u.id))
        .limit(query.limit)
        .offset(query.offset);
      return {
        items: items.map(({ mfaEnabledAt, dailyReportOffAt, ...rest }) => ({
          ...rest,
          mfaEnabled: !!mfaEnabledAt,
          // Client contacts only: does the morning report email go to them (D-121)?
          dailyReport: rest.role === "CLIENT_VIEWER" ? dailyReportOffAt === null : null,
        })),
        total: total?.n ?? 0,
      };
    });
  }

  async listInvitations(p: TenantPrincipal) {
    const i = schema.invitations;
    return this.tenantDb.run(p.tenantId, (tx) =>
      tx
        .select({
          id: i.id,
          email: i.email,
          fullName: i.fullName,
          role: i.role,
          expiresAt: i.expiresAt,
          createdAt: i.createdAt,
        })
        .from(i)
        .where(and(isNull(i.acceptedAt), isNull(i.revokedAt), gt(i.expiresAt, new Date())))
        .orderBy(desc(i.createdAt))
        .limit(200),
    );
  }

  async invite(p: TenantPrincipal, input: InviteRequest, ctx: RequestCtx) {
    if (!canAssignRole(p.role, input.role)) throw new AppProblem("FORBIDDEN");
    await this.invitations.assertEmailFree(input.email);
    const clientId = input.role === "CLIENT_VIEWER" ? (input.clientId ?? null) : null;
    const { invite, companyName } = await this.tenantDb.run(p.tenantId, async (tx) => {
      if (input.role === "CLIENT_VIEWER") await requireFeature(tx, "clientPortal");
      if (clientId) {
        const [c] = await tx
          .select({ id: schema.clients.id })
          .from(schema.clients)
          .where(and(eq(schema.clients.id, clientId), isNull(schema.clients.deletedAt)));
        if (!c) throw fieldError(["clientId"], "Pick a client from the list");
      }
      const [t] = await tx.select({ name: schema.tenants.name }).from(schema.tenants);
      const invite = await this.invitations.createInTx(tx, {
        tenantId: p.tenantId,
        email: input.email,
        fullName: input.fullName,
        role: input.role,
        invitedBy: p.userId,
        byPlatform: false,
        clientId,
      });
      await this.audit.record(tx, {
        tenantId: p.tenantId,
        actor: { type: "user", id: p.userId },
        action: "user.invited",
        targetType: "invitation",
        targetId: invite.id,
        data: { email: input.email, role: input.role, fullName: input.fullName, clientId },
        ctx,
      });
      return { invite, companyName: t?.name ?? "" };
    });
    const emailSent = await this.invitations.sendEmail(invite, companyName);
    return {
      id: invite.id,
      email: invite.email,
      role: invite.role,
      expiresAt: invite.expiresAt,
      emailSent,
    };
  }

  async resendInvitation(p: TenantPrincipal, id: string, ctx: RequestCtx) {
    const { invite, companyName } = await this.tenantDb.run(p.tenantId, async (tx) => {
      const [old] = await tx.select().from(schema.invitations).where(eq(schema.invitations.id, id));
      if (!old || old.acceptedAt || old.revokedAt) throw new AppProblem("NOT_FOUND");
      if (!canAssignRole(p.role, old.role)) throw new AppProblem("FORBIDDEN");
      const [t] = await tx.select({ name: schema.tenants.name }).from(schema.tenants);
      const invite = await this.invitations.createInTx(tx, {
        tenantId: p.tenantId,
        email: old.email,
        fullName: old.fullName,
        role: old.role,
        invitedBy: p.userId,
        byPlatform: false,
        clientId: old.clientId,
      });
      await this.audit.record(tx, {
        tenantId: p.tenantId,
        actor: { type: "user", id: p.userId },
        action: "user.invite_resent",
        targetType: "invitation",
        targetId: invite.id,
        data: { replaces: id, email: old.email },
        ctx,
      });
      return { invite, companyName: t?.name ?? "" };
    });
    const emailSent = await this.invitations.sendEmail(invite, companyName);
    return { id: invite.id, expiresAt: invite.expiresAt, emailSent };
  }

  async revokeInvitation(p: TenantPrincipal, id: string, ctx: RequestCtx) {
    await this.tenantDb.run(p.tenantId, async (tx) => {
      const done = await tx
        .update(schema.invitations)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(schema.invitations.id, id),
            isNull(schema.invitations.acceptedAt),
            isNull(schema.invitations.revokedAt),
          ),
        )
        .returning({ email: schema.invitations.email });
      if (done.length === 0) throw new AppProblem("NOT_FOUND");
      await this.audit.record(tx, {
        tenantId: p.tenantId,
        actor: { type: "user", id: p.userId },
        action: "user.invite_cancelled",
        targetType: "invitation",
        targetId: id,
        data: { email: done[0]!.email },
        ctx,
      });
    });
  }

  /**
   * Change someone's role or switch their account off/on. Guard rails:
   * - you can't change yourself (ask another owner/admin);
   * - only an OWNER can make or change an OWNER;
   * - the company always keeps at least one active OWNER;
   * - switching someone off ends all their sessions immediately at next refresh.
   */
  async update(
    p: TenantPrincipal,
    userId: string,
    input: z.infer<typeof UpdateUserRequest>,
    ctx: RequestCtx,
  ) {
    if (userId === p.userId)
      throw new AppProblem("FORBIDDEN", "You can't change your own account here");
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const [target] = await tx.select().from(schema.users).where(eq(schema.users.id, userId));
      if (!target || target.deletedAt) throw new AppProblem("NOT_FOUND");
      if (target.role === "OWNER" && p.role !== "OWNER") throw new AppProblem("FORBIDDEN");
      if (target.role === "GUARD" && input.role && input.role !== "GUARD") {
        throw new AppProblem("CONFLICT", "Guards keep the guard role");
      }
      if (input.role && input.role !== target.role && !canAssignRole(p.role, input.role)) {
        throw new AppProblem("FORBIDDEN");
      }
      const losesOwner =
        target.role === "OWNER" &&
        target.status === "active" &&
        ((input.role && input.role !== "OWNER") || input.status === "disabled");
      if (losesOwner) {
        const [owners] = await tx
          .select({ n: count() })
          .from(schema.users)
          .where(
            and(
              eq(schema.users.role, "OWNER"),
              eq(schema.users.status, "active"),
              isNull(schema.users.deletedAt),
            ),
          );
        if ((owners?.n ?? 0) <= 1)
          throw new AppProblem("CONFLICT", "The company needs at least one owner");
      }

      const patch: { role?: TenantRole; status?: "active" | "disabled" } = {};
      if (input.role && input.role !== target.role) patch.role = input.role;
      if (input.status && input.status !== target.status) patch.status = input.status;
      if (Object.keys(patch).length === 0)
        return { id: target.id, role: target.role, status: target.status };

      const [updated] = await tx
        .update(schema.users)
        .set(patch)
        .where(eq(schema.users.id, userId))
        .returning();
      if (patch.status === "disabled" || patch.role) {
        // Role or access changed: make them sign in again so the new rules apply everywhere.
        await this.sessions.revokeAllForUser(
          tx,
          p.tenantId,
          userId,
          patch.status ? "disabled" : "role_changed",
        );
      }
      await this.audit.record(tx, {
        tenantId: p.tenantId,
        actor: { type: "user", id: p.userId },
        action:
          patch.status === "disabled"
            ? "user.disabled"
            : patch.status === "active"
              ? "user.enabled"
              : "user.role_changed",
        targetType: "user",
        targetId: userId,
        data: {
          ...(patch.role && { role: { from: target.role, to: patch.role } }),
          ...(patch.status && { status: { from: target.status, to: patch.status } }),
        },
        ctx,
      });
      return { id: updated!.id, role: updated!.role, status: updated!.status };
    });
  }
}
