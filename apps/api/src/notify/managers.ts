import { schema, type Tx } from "@guardops/db";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";

/** The event's site, or the guard's home site when the event has none. */
export async function siteOrHome(tx: Tx, guardId: string, siteId: string | null) {
  if (siteId) return siteId;
  const [guard] = await tx
    .select({ homeSiteId: schema.users.homeSiteId })
    .from(schema.users)
    .where(eq(schema.users.id, guardId));
  return guard?.homeSiteId ?? null;
}

/** Who hears about a guard's problem: owners, admins, ops managers, plus that site's supervisors. */
export async function managersFor(tx: Tx, guardId: string, siteId: string | null) {
  const site = await siteOrHome(tx, guardId, siteId);
  const managers = await tx
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(
      and(
        isNull(schema.users.deletedAt),
        eq(schema.users.status, "active"),
        or(
          inArray(schema.users.role, ["OWNER", "ADMIN", "OPS_MANAGER"]),
          site
            ? and(
                eq(schema.users.role, "SUPERVISOR"),
                sql`EXISTS (SELECT 1 FROM user_site_scopes s WHERE s.user_id = ${schema.users.id} AND s.site_id = ${site})`,
              )
            : sql`false`,
        ),
      ),
    );
  return managers.map((m) => m.id);
}
