import { Injectable } from "@nestjs/common";
import { schema } from "@guardops/db";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { AuditService } from "../audit/audit.service.js";
import type { RequestCtx, TenantPrincipal } from "../auth/principal.js";
import { AppProblem } from "../common/problem.filter.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";

export const DailyReportSwitch = z.object({ dailyReport: z.boolean() });

/**
 * The morning report email (spec §12.3), per client contact (DECISIONS D-121): the contact switches
 * it off or on in the client portal, or the office does it for them (Settings → Users). Both are in
 * the activity log. A contact who is switched off still sees the report in the portal.
 */
@Injectable()
export class ReportEmailsService {
  constructor(
    private readonly tenantDb: TenantDb,
    private readonly audit: AuditService,
  ) {}

  /** The contact's own setting (client portal). */
  mine(p: TenantPrincipal) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const c = await this.contact(tx, p.userId);
      return { email: c.email, dailyReport: c.dailyReportOffAt === null };
    });
  }

  /** Switches the morning report email on or off for one contact (themself, or by the office). */
  set(p: TenantPrincipal, contactId: string, on: boolean, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const c = await this.contact(tx, contactId);
      const wasOn = c.dailyReportOffAt === null;
      if (wasOn !== on) {
        await tx
          .update(schema.users)
          .set({ dailyReportOffAt: on ? null : new Date() })
          .where(eq(schema.users.id, contactId));
        await this.audit.record(tx, {
          tenantId: p.tenantId,
          actor: { type: "user", id: p.userId },
          action: on ? "client_report.emails_on" : "client_report.emails_off",
          targetType: "user",
          targetId: contactId,
          data: { by: p.userId === contactId ? "contact" : "office" },
          ctx,
        });
      }
      return { dailyReport: on };
    });
  }

  private async contact(tx: Parameters<Parameters<TenantDb["run"]>[1]>[0], id: string) {
    const u = schema.users;
    const [c] = await tx
      .select({ email: u.email, role: u.role, dailyReportOffAt: u.dailyReportOffAt })
      .from(u)
      .where(and(eq(u.id, id), isNull(u.deletedAt)));
    if (!c) throw new AppProblem("NOT_FOUND");
    if (c.role !== "CLIENT_VIEWER")
      throw new AppProblem("CONFLICT", "Only client contacts get the morning report");
    return c;
  }
}
