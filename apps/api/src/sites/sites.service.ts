import { Inject, Injectable } from "@nestjs/common";
import { generateRoster, newId, schema, type Tx } from "@guardops/db";
import {
  addDays,
  checkpointQrPayload,
  type CheckpointInput,
  type ClientInput,
  localDateOf,
  type PostInput,
  PatrolOverride,
  resolvePatrolSettings,
  ROSTER_HORIZON_DAYS,
  type SiteInput,
  TenantSettings,
} from "@guardops/shared";
import {
  and,
  asc,
  eq,
  ilike,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  sql,
  type SQL,
} from "drizzle-orm";
import QRCode from "qrcode";
import { AuditService, diff } from "../audit/audit.service.js";
import { DataCrypto, randomToken } from "../auth/crypto/secrets.js";
import type { RequestCtx, TenantPrincipal } from "../auth/principal.js";
import { AppProblem } from "../common/problem.filter.js";
import { escapeLike, fieldError, pgError, RESTORE_WINDOW_MS } from "../common/validation.js";
import { ENV, type Env } from "../config/env.js";
import { SiteScope } from "../tenancy/site-scope.service.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";

const s = schema.sites;
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function newTagUid(): string {
  const bytes = Buffer.from(randomToken(16), "base64url");
  return Array.from({ length: 16 }, (_, i) => BASE32[bytes[i]! % 32]).join("");
}

/** Columns of a site as the API returns them (boundary as GeoJSON). */
const siteColumns = {
  id: s.id,
  clientId: s.clientId,
  name: s.name,
  address: s.address,
  timezone: s.timezone,
  boundary: sql<unknown>`ST_AsGeoJSON(${s.geofence}, 7)::json`.as("boundary"),
  center: sql<unknown>`ST_AsGeoJSON(${s.center}, 7)::json`.as("center"),
  radiusM: s.radiusM,
  indoor: s.indoor,
  accuracyThresholdM: s.accuracyThresholdM,
  patrolOverrides: s.patrolOverrides,
  createdAt: s.createdAt,
  updatedAt: s.updatedAt,
  deletedAt: s.deletedAt,
};

/**
 * Clients, sites (with the drawn boundary), posts and checkpoints (spec §12.2 Sites). Supervisors see
 * only their own sites. Every change is audit-logged in the same transaction.
 */
@Injectable()
export class SitesService {
  private readonly crypto: DataCrypto;

  constructor(
    @Inject(ENV) env: Env,
    private readonly tenantDb: TenantDb,
    private readonly audit: AuditService,
    private readonly scope: SiteScope,
  ) {
    this.crypto = new DataCrypto(env.AUTH_DATA_KEY);
  }

  private record(
    tx: Tx,
    p: TenantPrincipal,
    ctx: RequestCtx,
    action: string,
    targetType: string,
    targetId: string,
    data: Record<string, unknown> = {},
  ) {
    return this.audit.record(tx, {
      tenantId: p.tenantId,
      actor: { type: "user", id: p.userId },
      action,
      targetType,
      targetId,
      data,
      ctx,
    });
  }

  private async companySettings(tx: Tx) {
    const [t] = await tx
      .select({ settings: schema.tenants.settings, timezone: schema.tenants.timezone })
      .from(schema.tenants);
    if (!t) throw new AppProblem("NOT_FOUND");
    return { settings: TenantSettings.parse(t.settings ?? {}), timezone: t.timezone };
  }

  // ── clients ──────────────────────────────────────────────────────────────────────────────────

  listClients(p: TenantPrincipal) {
    const c = schema.clients;
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const ids = await this.scope.siteIds(tx, p);
      const where: SQL[] = [isNull(c.deletedAt)];
      if (ids !== null) {
        // Scoped people see only clients of their sites.
        where.push(
          ids.length === 0
            ? sql`false`
            : inArray(
                c.id,
                tx
                  .select({ id: s.clientId })
                  .from(s)
                  .where(and(inArray(s.id, ids), isNotNull(s.clientId))),
              ),
        );
      }
      const rows = await tx
        .select({
          id: c.id,
          name: c.name,
          contactName: c.contactName,
          contactPhone: c.contactPhone,
          contactEmail: c.contactEmail,
          notes: c.notes,
          siteCount: sql<number>`(SELECT count(*)::int FROM sites x WHERE x.client_id = ${c.id} AND x.deleted_at IS NULL)`,
        })
        .from(c)
        .where(and(...where))
        .orderBy(asc(c.name))
        .limit(1000);
      return rows;
    });
  }

  createClient(p: TenantPrincipal, input: ClientInput, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const [row] = await tx
        .insert(schema.clients)
        .values({ id: newId(), tenantId: p.tenantId, ...input })
        .returning();
      await this.record(tx, p, ctx, "client.created", "client", row!.id, { name: input.name });
      return row!;
    });
  }

  updateClient(p: TenantPrincipal, id: string, input: ClientInput, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const [before] = await tx
        .select()
        .from(schema.clients)
        .where(and(eq(schema.clients.id, id), isNull(schema.clients.deletedAt)));
      if (!before) throw new AppProblem("NOT_FOUND");
      const [after] = await tx
        .update(schema.clients)
        .set(input)
        .where(eq(schema.clients.id, id))
        .returning();
      await this.record(tx, p, ctx, "client.updated", "client", id, {
        changes: diff(before, after!),
      });
      return after!;
    });
  }

  removeClient(p: TenantPrincipal, id: string, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const [inUse] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(s)
        .where(and(eq(s.clientId, id), isNull(s.deletedAt)));
      if ((inUse?.n ?? 0) > 0) {
        throw new AppProblem("CONFLICT", "Move or remove this client's sites first");
      }
      const done = await tx
        .update(schema.clients)
        .set({ deletedAt: new Date() })
        .where(and(eq(schema.clients.id, id), isNull(schema.clients.deletedAt)))
        .returning({ id: schema.clients.id });
      if (done.length === 0) throw new AppProblem("NOT_FOUND");
      await this.record(tx, p, ctx, "client.removed", "client", id);
    });
  }

  restoreClient(p: TenantPrincipal, id: string, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const done = await tx
        .update(schema.clients)
        .set({ deletedAt: null })
        .where(
          and(
            eq(schema.clients.id, id),
            sql`${schema.clients.deletedAt} > now() - make_interval(secs => ${RESTORE_WINDOW_MS / 1000})`,
          ),
        )
        .returning({ id: schema.clients.id });
      if (done.length === 0) throw new AppProblem("NOT_FOUND");
      await this.record(tx, p, ctx, "client.restored", "client", id);
    });
  }

  // ── sites ────────────────────────────────────────────────────────────────────────────────────

  listSites(p: TenantPrincipal, q?: { q?: string; clientId?: string }) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const ids = await this.scope.siteIds(tx, p);
      const where: (SQL | undefined)[] = [isNull(s.deletedAt), this.scope.siteCondition(s.id, ids)];
      if (q?.q) where.push(ilike(s.name, `%${escapeLike(q.q)}%`));
      if (q?.clientId) where.push(eq(s.clientId, q.clientId));
      return tx
        .select({
          ...siteColumns,
          clientName: schema.clients.name,
          postCount: sql<number>`(SELECT count(*)::int FROM posts x WHERE x.site_id = ${s.id} AND x.deleted_at IS NULL)`,
        })
        .from(s)
        .leftJoin(schema.clients, eq(schema.clients.id, s.clientId))
        .where(and(...where))
        .orderBy(asc(s.name))
        .limit(2000);
    });
  }

  async getSite(p: TenantPrincipal, id: string) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      await this.scope.assertSite(tx, p, id);
      const [site] = await tx
        .select(siteColumns)
        .from(s)
        .where(and(eq(s.id, id), isNull(s.deletedAt)));
      if (!site) throw new AppProblem("NOT_FOUND");
      const { settings } = await this.companySettings(tx);
      const posts = await tx
        .select()
        .from(schema.posts)
        .where(and(eq(schema.posts.siteId, id), isNull(schema.posts.deletedAt)))
        .orderBy(asc(schema.posts.sortOrder), asc(schema.posts.name));
      const cps = posts.length
        ? await tx
            .select({
              id: schema.checkpoints.id,
              postId: schema.checkpoints.postId,
              label: schema.checkpoints.label,
              tagUid: schema.checkpoints.tagUid,
              routeOrder: schema.checkpoints.routeOrder,
              location: sql<unknown>`ST_AsGeoJSON(${schema.checkpoints.location}, 7)::json`,
            })
            .from(schema.checkpoints)
            .where(
              and(
                inArray(
                  schema.checkpoints.postId,
                  posts.map((x) => x.id),
                ),
                isNull(schema.checkpoints.deletedAt),
              ),
            )
            .orderBy(asc(schema.checkpoints.routeOrder))
        : [];
      const siteOverride = PatrolOverride.safeParse(site.patrolOverrides ?? {}).data ?? {};
      const sitePatrol = resolvePatrolSettings(settings.patrols, siteOverride);
      return {
        ...site,
        patrol: sitePatrol.ok ? sitePatrol.value : null,
        posts: posts.map((post) => {
          const r = resolvePatrolSettings(
            settings.patrols,
            siteOverride,
            PatrolOverride.safeParse(post.patrolOverrides ?? {}).data ?? {},
          );
          return {
            id: post.id,
            name: post.name,
            instructions: post.instructions,
            patrolOverrides: post.patrolOverrides,
            sortOrder: post.sortOrder,
            patrol: r.ok ? r.value : null,
            checkpoints: cps.filter((c) => c.postId === post.id),
          };
        }),
      };
    });
  }

  /** Checks the site + every post's patrol overrides still fit together (spec §10.1). */
  private checkPatrol(
    settings: TenantSettings,
    site: PatrolOverride | null | undefined,
    posts: { overrides: unknown }[],
    path: string[],
  ) {
    const r = resolvePatrolSettings(settings.patrols, site ?? {});
    if (!r.ok) throw fieldError(path, r.message);
    for (const post of posts) {
      const pr = resolvePatrolSettings(
        settings.patrols,
        site ?? {},
        PatrolOverride.safeParse(post.overrides ?? {}).data ?? {},
      );
      if (!pr.ok) throw fieldError(path, `${pr.message} (for one of this site's posts)`);
    }
  }

  private geoValues(input: SiteInput) {
    const json = JSON.stringify(input.boundary);
    return {
      geofence: sql`ST_SetSRID(ST_GeomFromGeoJSON(${json}), 4326)`,
      center: sql`ST_PointOnSurface(ST_SetSRID(ST_GeomFromGeoJSON(${json}), 4326))`,
    };
  }

  private async withGeoErrors<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      const e = pgError(err);
      if (e.code === "23514" && e.constraint === "sites_geofence_check") {
        throw fieldError(["boundary"], "The boundary lines cross. Draw it again");
      }
      if (e.code === "23503" && e.constraint?.includes("client")) {
        throw fieldError(["clientId"], "Pick a client from the list");
      }
      throw err;
    }
  }

  createSite(p: TenantPrincipal, input: SiteInput, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const { settings, timezone } = await this.companySettings(tx);
      this.checkPatrol(settings, input.patrolOverrides, [], ["patrolOverrides"]);
      const id = newId();
      await this.withGeoErrors(() =>
        tx.insert(s).values({
          id,
          tenantId: p.tenantId,
          clientId: input.clientId ?? null,
          name: input.name,
          address: input.address ?? null,
          timezone: input.timezone ?? timezone,
          radiusM: input.radiusM ?? null,
          indoor: input.indoor,
          accuracyThresholdM: input.accuracyThresholdM ?? null,
          patrolOverrides: input.patrolOverrides ?? null,
          ...(this.geoValues(input) as unknown as { geofence: string; center: string }),
        }),
      );
      // Every site starts with one post, so shifts can be planned straight away.
      await tx
        .insert(schema.posts)
        .values({ id: newId(), tenantId: p.tenantId, siteId: id, name: "Main post" });
      await this.record(tx, p, ctx, "site.created", "site", id, {
        name: input.name,
        clientId: input.clientId ?? null,
      });
      return { id };
    });
  }

  updateSite(p: TenantPrincipal, id: string, input: SiteInput, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      await this.scope.assertSite(tx, p, id);
      const [before] = await tx
        .select(siteColumns)
        .from(s)
        .where(and(eq(s.id, id), isNull(s.deletedAt)));
      if (!before) throw new AppProblem("NOT_FOUND");
      const { settings } = await this.companySettings(tx);
      const posts = await tx
        .select({ overrides: schema.posts.patrolOverrides })
        .from(schema.posts)
        .where(and(eq(schema.posts.siteId, id), isNull(schema.posts.deletedAt)));
      this.checkPatrol(settings, input.patrolOverrides, posts, ["patrolOverrides"]);
      await this.withGeoErrors(() =>
        tx
          .update(s)
          .set({
            clientId: input.clientId ?? null,
            name: input.name,
            address: input.address ?? null,
            timezone: input.timezone ?? before.timezone,
            radiusM: input.radiusM ?? null,
            indoor: input.indoor,
            accuracyThresholdM: input.accuracyThresholdM ?? null,
            patrolOverrides: input.patrolOverrides ?? null,
            ...(this.geoValues(input) as unknown as { geofence: string; center: string }),
          })
          .where(eq(s.id, id)),
      );
      const [after] = await tx.select(siteColumns).from(s).where(eq(s.id, id));
      const changes = diff(
        {
          ...before,
          boundary: JSON.stringify(before.boundary),
          center: undefined,
          updatedAt: undefined,
        },
        {
          ...after!,
          boundary: JSON.stringify(after!.boundary),
          center: undefined,
          updatedAt: undefined,
        },
      );
      if ("boundary" in changes) changes.boundary = "redrawn";
      await this.record(tx, p, ctx, "site.updated", "site", id, { changes });
      return { id };
    });
  }

  /**
   * Remove a site (restorable for 30 days). Its future shifts are cancelled so nobody is sent there;
   * restoring brings back the shifts from its patterns.
   */
  removeSite(p: TenantPrincipal, id: string, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      await this.scope.assertSite(tx, p, id);
      const done = await tx
        .update(s)
        .set({ deletedAt: new Date() })
        .where(and(eq(s.id, id), isNull(s.deletedAt)))
        .returning({ name: s.name });
      if (done.length === 0) throw new AppProblem("NOT_FOUND");
      const future = await tx
        .update(schema.shifts)
        .set({ status: "cancelled", cancelReason: "site_removed" })
        .where(
          and(
            eq(schema.shifts.siteId, id),
            eq(schema.shifts.status, "scheduled"),
            sql`${schema.shifts.startAt} > now()`,
          ),
        )
        .returning({ id: schema.shifts.id });
      if (future.length > 0) {
        await tx
          .update(schema.shiftAssignments)
          .set({ status: "cancelled" })
          .where(
            and(
              inArray(
                schema.shiftAssignments.shiftId,
                future.map((f) => f.id),
              ),
              notInArray(schema.shiftAssignments.status, ["cancelled", "replaced"]),
            ),
          );
      }
      await this.record(tx, p, ctx, "site.removed", "site", id, {
        name: done[0]!.name,
        cancelledShifts: future.length,
      });
      return { cancelledShifts: future.length };
    });
  }

  restoreSite(p: TenantPrincipal, id: string, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const done = await tx
        .update(s)
        .set({ deletedAt: null })
        .where(
          and(
            eq(s.id, id),
            sql`${s.deletedAt} > now() - make_interval(secs => ${RESTORE_WINDOW_MS / 1000})`,
          ),
        )
        .returning({ name: s.name, timezone: s.timezone });
      if (done.length === 0) throw new AppProblem("NOT_FOUND");
      // Patterns at this site fill the coming weeks again.
      const { settings } = await this.companySettings(tx);
      const templates = await tx
        .select({ id: schema.rosterTemplates.id })
        .from(schema.rosterTemplates)
        .where(
          and(eq(schema.rosterTemplates.siteId, id), isNull(schema.rosterTemplates.deletedAt)),
        );
      const today = localDateOf(new Date(), done[0]!.timezone);
      for (const t of templates) {
        await generateRoster(tx, {
          tenantId: p.tenantId,
          templateId: t.id,
          from: today,
          to: addDays(today, ROSTER_HORIZON_DAYS),
          rules: settings.shiftRules,
          actorId: p.userId,
        });
      }
      await this.record(tx, p, ctx, "site.restored", "site", id, { name: done[0]!.name });
    });
  }

  // ── posts ────────────────────────────────────────────────────────────────────────────────────

  private async postWithSite(tx: Tx, p: TenantPrincipal, postId: string) {
    const [post] = await tx
      .select()
      .from(schema.posts)
      .where(and(eq(schema.posts.id, postId), isNull(schema.posts.deletedAt)));
    if (!post) throw new AppProblem("NOT_FOUND");
    await this.scope.assertSite(tx, p, post.siteId);
    return post;
  }

  createPost(p: TenantPrincipal, siteId: string, input: PostInput, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      await this.scope.assertSite(tx, p, siteId);
      const [site] = await tx
        .select({ overrides: s.patrolOverrides })
        .from(s)
        .where(and(eq(s.id, siteId), isNull(s.deletedAt)));
      if (!site) throw new AppProblem("NOT_FOUND");
      const { settings } = await this.companySettings(tx);
      this.checkPatrol(
        settings,
        PatrolOverride.safeParse(site.overrides ?? {}).data,
        [{ overrides: input.patrolOverrides }],
        ["patrolOverrides"],
      );
      const [{ n }] = (await tx
        .select({ n: sql<number>`coalesce(max(${schema.posts.sortOrder}), -1)::int + 1` })
        .from(schema.posts)
        .where(eq(schema.posts.siteId, siteId))) as [{ n: number }];
      const id = newId();
      await tx.insert(schema.posts).values({
        id,
        tenantId: p.tenantId,
        siteId,
        name: input.name,
        instructions: input.instructions ?? null,
        patrolOverrides: input.patrolOverrides ?? null,
        sortOrder: n,
      });
      await this.record(tx, p, ctx, "post.created", "post", id, { siteId, name: input.name });
      return { id };
    });
  }

  updatePost(p: TenantPrincipal, postId: string, input: PostInput, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const before = await this.postWithSite(tx, p, postId);
      const [site] = await tx
        .select({ overrides: s.patrolOverrides })
        .from(s)
        .where(eq(s.id, before.siteId));
      const { settings } = await this.companySettings(tx);
      this.checkPatrol(
        settings,
        PatrolOverride.safeParse(site?.overrides ?? {}).data,
        [{ overrides: input.patrolOverrides }],
        ["patrolOverrides"],
      );
      const [after] = await tx
        .update(schema.posts)
        .set({
          name: input.name,
          instructions: input.instructions ?? null,
          patrolOverrides: input.patrolOverrides ?? null,
        })
        .where(eq(schema.posts.id, postId))
        .returning();
      await this.record(tx, p, ctx, "post.updated", "post", postId, {
        changes: diff({ ...before, updatedAt: undefined }, { ...after!, updatedAt: undefined }),
      });
      return { id: postId };
    });
  }

  removePost(p: TenantPrincipal, postId: string, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const post = await this.postWithSite(tx, p, postId);
      const [{ n }] = (await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(schema.posts)
        .where(and(eq(schema.posts.siteId, post.siteId), isNull(schema.posts.deletedAt)))) as [
        { n: number },
      ];
      if (n <= 1) throw new AppProblem("CONFLICT", "A site needs at least one post");
      await tx
        .update(schema.posts)
        .set({ deletedAt: new Date() })
        .where(eq(schema.posts.id, postId));
      await this.record(tx, p, ctx, "post.removed", "post", postId, { name: post.name });
    });
  }

  // ── checkpoints ──────────────────────────────────────────────────────────────────────────────

  createCheckpoint(p: TenantPrincipal, postId: string, input: CheckpointInput, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      await this.postWithSite(tx, p, postId);
      const [{ n }] = (await tx
        .select({ n: sql<number>`coalesce(max(${schema.checkpoints.routeOrder}), 0)::int + 1` })
        .from(schema.checkpoints)
        .where(
          and(eq(schema.checkpoints.postId, postId), isNull(schema.checkpoints.deletedAt)),
        )) as [{ n: number }];
      const id = newId();
      const tagUid = newTagUid();
      await tx.insert(schema.checkpoints).values({
        id,
        tenantId: p.tenantId,
        postId,
        label: input.label,
        tagUid,
        routeOrder: n,
        secretEnc: this.crypto.encrypt(randomToken(32)),
        ...(input.location && {
          location:
            sql`ST_SetSRID(ST_GeomFromGeoJSON(${JSON.stringify(input.location)}), 4326)` as unknown as string,
        }),
      });
      await this.record(tx, p, ctx, "checkpoint.created", "checkpoint", id, {
        postId,
        label: input.label,
      });
      return { id, tagUid, routeOrder: n };
    });
  }

  updateCheckpoint(
    p: TenantPrincipal,
    id: string,
    input: CheckpointInput & { routeOrder?: number },
    ctx: RequestCtx,
  ) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const [cp] = await tx
        .select({ postId: schema.checkpoints.postId, label: schema.checkpoints.label })
        .from(schema.checkpoints)
        .where(and(eq(schema.checkpoints.id, id), isNull(schema.checkpoints.deletedAt)));
      if (!cp) throw new AppProblem("NOT_FOUND");
      await this.postWithSite(tx, p, cp.postId);
      await tx
        .update(schema.checkpoints)
        .set({
          label: input.label,
          ...(input.routeOrder !== undefined && { routeOrder: input.routeOrder }),
          location: (input.location
            ? sql`ST_SetSRID(ST_GeomFromGeoJSON(${JSON.stringify(input.location)}), 4326)`
            : null) as unknown as string,
        })
        .where(eq(schema.checkpoints.id, id));
      await this.record(tx, p, ctx, "checkpoint.updated", "checkpoint", id, {
        label: { from: cp.label, to: input.label },
      });
    });
  }

  removeCheckpoint(p: TenantPrincipal, id: string, ctx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const [cp] = await tx
        .select({ postId: schema.checkpoints.postId, label: schema.checkpoints.label })
        .from(schema.checkpoints)
        .where(and(eq(schema.checkpoints.id, id), isNull(schema.checkpoints.deletedAt)));
      if (!cp) throw new AppProblem("NOT_FOUND");
      await this.postWithSite(tx, p, cp.postId);
      await tx
        .update(schema.checkpoints)
        .set({ deletedAt: new Date() })
        .where(eq(schema.checkpoints.id, id));
      await this.record(tx, p, ctx, "checkpoint.removed", "checkpoint", id, { label: cp.label });
    });
  }

  /** Printable QR posters for every checkpoint of a site (spec §12.2 "QR poster printing"). */
  async posters(p: TenantPrincipal, siteId: string) {
    const site = await this.getSite(p, siteId);
    const [company] = await this.tenantDb.run(p.tenantId, (tx) =>
      tx.select({ name: schema.tenants.name }).from(schema.tenants),
    );
    const items = [];
    for (const post of site.posts) {
      for (const cp of post.checkpoints) {
        items.push({
          id: cp.id,
          label: cp.label,
          postName: post.name,
          routeOrder: cp.routeOrder,
          tagUid: cp.tagUid,
          qrSvg: await QRCode.toString(checkpointQrPayload(cp.tagUid), {
            type: "svg",
            margin: 1,
            errorCorrectionLevel: "M",
          }),
        });
      }
    }
    return { siteName: site.name, companyName: company?.name ?? "", items };
  }
}
