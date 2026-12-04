import { Controller, Get, Query } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { schema } from "@guardops/db";
import { and, desc, eq, like, lt, type SQL } from "drizzle-orm";
import { z } from "zod";
import {
  assertTenant,
  CurrentPrincipal,
  ForKind,
  type Principal,
  Requires,
} from "../auth/principal.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const AuditQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  /** Keyset cursor from the previous page: the last id seen (UUID v7 ids are time-ordered). */
  cursor: z.string().regex(UUID).optional(),
  action: z
    .string()
    .regex(/^[a-z_.]{1,60}$/)
    .optional(),
  targetId: z.string().regex(UUID).optional(),
});

/** Audit log viewer (spec §12.2 "Audit log viewer"). Newest first, keyset-paginated (fast at any size). */
@ApiTags("audit")
@ForKind("tenant")
@Controller("v1/audit")
export class AuditController {
  constructor(private readonly tenantDb: TenantDb) {}

  @Get()
  @Requires("audit.read")
  async list(@CurrentPrincipal() p: Principal, @Query() query: unknown) {
    assertTenant(p);
    const q = AuditQuery.parse(query);
    const a = schema.auditLogs;
    const conds: SQL[] = [];
    if (q.cursor) conds.push(lt(a.id, q.cursor));
    if (q.action) conds.push(like(a.action, `${q.action}%`));
    if (q.targetId) conds.push(eq(a.targetId, q.targetId));
    const rows = await this.tenantDb.run(p.tenantId, (tx) =>
      tx
        .select({
          id: a.id,
          createdAt: a.createdAt,
          actorType: a.actorType,
          actorId: a.actorId,
          actorName: a.actorName,
          action: a.action,
          targetType: a.targetType,
          targetId: a.targetId,
          ip: a.ip,
          data: a.data,
        })
        .from(a)
        .where(conds.length ? and(...conds) : undefined)
        .orderBy(desc(a.id))
        .limit(q.limit + 1),
    );
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    return {
      items: page,
      nextCursor: rows.length > q.limit && last ? last.id : null,
    };
  }
}
