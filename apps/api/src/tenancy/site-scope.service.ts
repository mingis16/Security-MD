import { Injectable } from "@nestjs/common";
import { schema, type Tx } from "@guardops/db";
import type { Role } from "@guardops/shared";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { TenantPrincipal } from "../auth/principal.js";
import { AppProblem } from "../common/problem.filter.js";

/** Roles that only ever see the sites they are given (spec §6). */
export const SITE_SCOPED_ROLES: readonly Role[] = ["SUPERVISOR", "CLIENT_VIEWER"];

/**
 * Supervisor / client-viewer site scoping (spec §6: "enforced in queries and covered by tests").
 * RLS keeps companies apart; this keeps a supervisor inside their own sites. A scoped person with no
 * sites sees nothing (DECISIONS D-026).
 */
@Injectable()
export class SiteScope {
  /** null = every site in the company; otherwise the only site ids this person may see. */
  async siteIds(tx: Tx, p: TenantPrincipal): Promise<string[] | null> {
    if (!SITE_SCOPED_ROLES.includes(p.role)) return null;
    const rows = await tx
      .select({ siteId: schema.userSiteScopes.siteId })
      .from(schema.userSiteScopes)
      .where(eq(schema.userSiteScopes.userId, p.userId));
    const ids = new Set(rows.map((r) => r.siteId));
    if (p.role === "CLIENT_VIEWER") {
      // A client contact sees every site of their client (D-093), plus any given by hand.
      const own = await tx.execute<{ id: string }>(sql`
        SELECT s.id FROM ${schema.sites} s JOIN ${schema.users} u ON u.client_id = s.client_id
         WHERE u.id = ${p.userId}::uuid AND s.deleted_at IS NULL`);
      for (const r of own.rows) ids.add(r.id);
    }
    return [...ids];
  }

  /** A WHERE condition on a site-id column, or undefined when everything is visible. */
  siteCondition(column: AnyPgColumn, ids: string[] | null): SQL | undefined {
    if (ids === null) return undefined;
    if (ids.length === 0) return sql`false`;
    return inArray(column, ids);
  }

  /** Throws NOT_FOUND (not FORBIDDEN: don't reveal that it exists) when the site is out of scope. */
  async assertSite(tx: Tx, p: TenantPrincipal, siteId: string): Promise<void> {
    const ids = await this.siteIds(tx, p);
    if (ids !== null && !ids.includes(siteId)) throw new AppProblem("NOT_FOUND");
  }

  /**
   * Guards a scoped person may see: their main site is in scope, or they have a shift at one of those
   * sites within 30 days either side of today.
   */
  staffCondition(ids: string[] | null): SQL | undefined {
    if (ids === null) return undefined;
    if (ids.length === 0) return sql`false`;
    const list = sql.join(
      ids.map((id) => sql`${id}::uuid`),
      sql`, `,
    );
    return sql`(${schema.users.homeSiteId} IN (${list}) OR EXISTS (
      SELECT 1 FROM ${schema.shiftAssignments} a JOIN ${schema.shifts} s ON s.id = a.shift_id
      WHERE a.guard_id = ${schema.users.id} AND s.site_id IN (${list})
        AND a.start_at BETWEEN now() - interval '30 days' AND now() + interval '30 days'))`;
  }

  async scopesFor(tx: Tx, userId: string): Promise<string[]> {
    const rows = await tx
      .select({ siteId: schema.userSiteScopes.siteId })
      .from(schema.userSiteScopes)
      .where(and(eq(schema.userSiteScopes.userId, userId)));
    return rows.map((r) => r.siteId);
  }
}
