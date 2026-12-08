import { Injectable } from "@nestjs/common";
import { loadPlan, newId, schema } from "@guardops/db";
import { CompanyProfile, defaultTenantSettings, Email, TenantStatus } from "@guardops/shared";
import { and, count, desc, eq, ilike, isNull, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { AuditService } from "../audit/audit.service.js";
import type { Principal, RequestCtx } from "../auth/principal.js";
import { AppProblem } from "../common/problem.filter.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import { InvitationsService } from "../users/invitations.service.js";
import { PlatformDb } from "./platform-db.service.js";

export const CreateTenantRequest = CompanyProfile.pick({
  name: true,
  country: true,
  timezone: true,
  currency: true,
  locale: true,
}).extend({
  ownerEmail: Email,
  ownerName: z.string().trim().min(2).max(120),
  trialDays: z.number().int().min(0).max(90).default(14),
});

export const SetStatusRequest = z.object({
  status: TenantStatus,
  reason: z.string().trim().min(3).max(500),
});

/** The company's monthly WhatsApp + SMS allowance (spec §14 quotas; SOS always sends). */
export const SetMessageQuotaRequest = z.object({
  messageQuotaMonthly: z.number().int().min(0).max(1_000_000),
  reason: z.string().trim().min(3).max(500),
});

export const ListTenantsQuery = z.object({
  q: z.string().trim().max(100).optional(),
  status: TenantStatus.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export function slugify(name: string): string {
  const base = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return base.length >= 2 ? base : `company-${base}`;
}

const actor = (p: Principal) => ({ type: "platform" as const, id: p.userId, name: null });

/**
 * Platform console → Companies (spec §12.4). Creating a company makes the tenant with recommended
 * settings and emails an OWNER invitation; the owner then runs the onboarding wizard themselves.
 */
@Injectable()
export class PlatformTenantsService {
  constructor(
    private readonly db: PlatformDb,
    private readonly invitations: InvitationsService,
    private readonly audit: AuditService,
    private readonly tenantDb: TenantDb,
  ) {}

  async list(p: Principal, q: z.infer<typeof ListTenantsQuery>, ctx: RequestCtx) {
    const t = schema.tenants;
    const conds: SQL[] = [isNull(t.deletedAt)];
    if (q.status) conds.push(eq(t.status, q.status));
    if (q.q)
      conds.push(
        or(ilike(t.name, `%${q.q.replace(/[\\%_]/g, "\\$&")}%`), ilike(t.slug, `%${q.q}%`))!,
      );
    const where = and(...conds);
    return this.db.run(
      { actor: actor(p), action: "platform.tenants.list", data: { q: q.q, status: q.status }, ctx },
      async (tx) => {
        const [total] = await tx.select({ n: count() }).from(t).where(where);
        const items = await tx
          .select({
            id: t.id,
            name: t.name,
            slug: t.slug,
            status: t.status,
            suspendedFor: t.suspendedFor,
            planCode: t.planCode,
            country: t.country,
            currency: t.currency,
            trialEndsAt: t.trialEndsAt,
            onboardingCompletedAt: t.onboardingCompletedAt,
            createdAt: t.createdAt,
            messageQuotaMonthly: t.messageQuotaMonthly,
            staff: sql<number>`(select count(*)::int from users u where u.tenant_id = ${t.id} and u.role <> 'GUARD' and u.deleted_at is null)`,
            guards: sql<number>`(select count(*)::int from users u where u.tenant_id = ${t.id} and u.role = 'GUARD' and u.deleted_at is null)`,
            lastActivityAt: sql<Date | null>`(select max(a.created_at) from audit_logs a where a.tenant_id = ${t.id})`,
            // Phase 9: the meter's latest day (guards with a shift that day) and last sign-in use.
            activeGuards: sql<
              number | null
            >`(select d.active_guards from usage_daily d where d.tenant_id = ${t.id} order by d.date desc limit 1)`,
            lastSeenAt: sql<Date | null>`(select max(s.last_used_at) from sessions s where s.tenant_id = ${t.id})`,
          })
          .from(t)
          .where(where)
          .orderBy(desc(t.createdAt))
          .limit(q.limit)
          .offset(q.offset);
        return { items, total: total?.n ?? 0 };
      },
    );
  }

  async create(p: Principal, input: z.infer<typeof CreateTenantRequest>, ctx: RequestCtx) {
    await this.invitations.assertEmailFree(input.ownerEmail);
    const tenantId = newId();
    const base = slugify(input.name);
    const { invite, tenant } = await this.db.run(
      {
        actor: actor(p),
        action: "platform.tenant_created",
        targetTenantId: tenantId,
        targetType: "tenant",
        targetId: tenantId,
        data: { name: input.name, ownerEmail: input.ownerEmail, trialDays: input.trialDays },
        ctx,
      },
      async (tx) => {
        const taken = await tx
          .select({ slug: schema.tenants.slug })
          .from(schema.tenants)
          .where(or(eq(schema.tenants.slug, base), ilike(schema.tenants.slug, `${base}-%`)));
        const slugs = new Set(taken.map((r) => r.slug));
        let slug = base;
        for (let i = 2; slugs.has(slug); i++) slug = `${base}-${i}`;

        // New companies start on the trial plan, with its message allowance (D-098).
        const trial = await loadPlan(tx, "trial");
        const [tenant] = await tx
          .insert(schema.tenants)
          .values({
            id: tenantId,
            name: input.name,
            slug,
            status: "trial",
            planCode: "trial",
            ...(trial ? { messageQuotaMonthly: trial.limits.messageQuotaMonthly } : {}),
            trialEndsAt: input.trialDays
              ? new Date(Date.now() + input.trialDays * 86_400_000)
              : null,
            country: input.country,
            timezone: input.timezone,
            currency: input.currency,
            locale: input.locale,
            branding: { primaryColor: null, logoKey: null },
            settings: defaultTenantSettings(),
          })
          .returning();
        const invite = await this.invitations.createInTx(tx, {
          tenantId,
          email: input.ownerEmail,
          fullName: input.ownerName,
          role: "OWNER",
          invitedBy: null,
          byPlatform: true,
        });
        await this.audit.record(tx, {
          tenantId,
          actor: actor(p),
          action: "company.created",
          targetType: "company",
          targetId: tenantId,
          data: { ownerEmail: input.ownerEmail, invitationId: invite.id },
          ctx,
        });
        return { invite, tenant: tenant! };
      },
    );
    const emailSent = await this.invitations.sendEmail(invite, tenant.name);
    return {
      id: tenant.id,
      name: tenant.name,
      slug: tenant.slug,
      status: tenant.status,
      ownerInviteSent: emailSent,
    };
  }

  /** Suspend (read-only, guards blocked), reactivate or archive a company. A reason is required. */
  async setStatus(
    p: Principal,
    tenantId: string,
    input: z.infer<typeof SetStatusRequest>,
    ctx: RequestCtx,
  ) {
    const result = await this.db.run(
      {
        actor: actor(p),
        action: "platform.tenant_status_changed",
        targetTenantId: tenantId,
        targetType: "tenant",
        targetId: tenantId,
        reason: input.reason,
        data: { to: input.status },
        ctx,
      },
      async (tx) => {
        const [before] = await tx
          .select({ status: schema.tenants.status, suspendedFor: schema.tenants.suspendedFor })
          .from(schema.tenants)
          .where(and(eq(schema.tenants.id, tenantId), isNull(schema.tenants.deletedAt)));
        if (!before) throw new AppProblem("NOT_FOUND");
        // A pause from the console is always "manual": guards are blocked too (spec §7). Pausing a
        // company already paused for non-payment turns it into a manual pause (D-101).
        const suspendedFor = input.status === "suspended" ? "manual" : null;
        const changed = before.status !== input.status || before.suspendedFor !== suspendedFor;
        const [after] = changed
          ? await tx
              .update(schema.tenants)
              .set({ status: input.status, suspendedFor, statusReason: input.reason })
              .where(eq(schema.tenants.id, tenantId))
              .returning({ id: schema.tenants.id, status: schema.tenants.status })
          : [];
        if (after) {
          await this.audit.record(tx, {
            tenantId,
            actor: actor(p),
            action: "company.status_changed",
            targetType: "company",
            targetId: tenantId,
            data: { from: before.status, to: input.status, reason: input.reason },
            ctx,
          });
        }
        return { id: tenantId, status: after?.status ?? before.status };
      },
    );
    this.tenantDb.forgetStatus(tenantId);
    return result;
  }

  /** Change a company's monthly WhatsApp + SMS allowance. Recorded in both audit logs. */
  async setMessageQuota(
    p: Principal,
    tenantId: string,
    input: z.infer<typeof SetMessageQuotaRequest>,
    ctx: RequestCtx,
  ) {
    return this.db.run(
      {
        actor: actor(p),
        action: "platform.tenant_message_quota_changed",
        targetTenantId: tenantId,
        targetType: "tenant",
        targetId: tenantId,
        reason: input.reason,
        data: { to: input.messageQuotaMonthly },
        ctx,
      },
      async (tx) => {
        const [before] = await tx
          .select({ cap: schema.tenants.messageQuotaMonthly })
          .from(schema.tenants)
          .where(and(eq(schema.tenants.id, tenantId), isNull(schema.tenants.deletedAt)));
        if (!before) throw new AppProblem("NOT_FOUND");
        if (before.cap !== input.messageQuotaMonthly) {
          // Kept as a per-company override so a plan change does not undo it (Phase 9).
          await tx
            .update(schema.tenants)
            .set({
              messageQuotaMonthly: input.messageQuotaMonthly,
              planOverrides: sql`jsonb_set(coalesce(${schema.tenants.planOverrides}, '{"features":{},"limits":{}}'::jsonb), '{limits,messageQuotaMonthly}', to_jsonb(${input.messageQuotaMonthly}::int), true)`,
            })
            .where(eq(schema.tenants.id, tenantId));
          await this.audit.record(tx, {
            tenantId,
            actor: actor(p),
            action: "company.message_quota_changed",
            targetType: "company",
            targetId: tenantId,
            data: { from: before.cap, to: input.messageQuotaMonthly, reason: input.reason },
            ctx,
          });
        }
        return { id: tenantId, messageQuotaMonthly: input.messageQuotaMonthly };
      },
    );
  }
}
