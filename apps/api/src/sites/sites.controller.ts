import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { CheckpointInput, ClientInput, PostInput, SiteInput } from "@guardops/shared";
import { z } from "zod";
import {
  assertTenant,
  CurrentPrincipal,
  ForKind,
  type Principal,
  ReqCtx,
  type RequestCtx,
  Requires,
} from "../auth/principal.js";
import { RateLimitService } from "../auth/rate-limit.service.js";
import { Id } from "../common/validation.js";
import { Geocoder } from "../geo/geocoder.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import { schema } from "@guardops/db";
import { SitesService } from "./sites.service.js";

const SiteQuery = z.object({
  q: z.string().trim().max(100).optional(),
  clientId: z.uuid().optional(),
});
const CheckpointUpdate = CheckpointInput.extend({
  routeOrder: z.number().int().min(0).max(500).optional(),
});

@ApiTags("sites")
@ForKind("tenant")
@Controller("v1/clients")
export class ClientsController {
  constructor(private readonly sites: SitesService) {}

  @Get()
  @Requires("sites.read")
  list(@CurrentPrincipal() p: Principal) {
    assertTenant(p);
    return this.sites.listClients(p);
  }

  @Post()
  @Requires("sites.write")
  create(@CurrentPrincipal() p: Principal, @Body() body: unknown, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    return this.sites.createClient(p, ClientInput.parse(body), ctx);
  }

  @Put(":id")
  @Requires("sites.write")
  update(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.sites.updateClient(p, Id.parse(id), ClientInput.parse(body), ctx);
  }

  @Delete(":id")
  @Requires("sites.write")
  async remove(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    await this.sites.removeClient(p, Id.parse(id), ctx);
    return { ok: true };
  }

  @Post(":id/restore")
  @HttpCode(200)
  @Requires("sites.write")
  async restore(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    await this.sites.restoreClient(p, Id.parse(id), ctx);
    return { ok: true };
  }
}

@ApiTags("sites")
@ForKind("tenant")
@Controller("v1/sites")
export class SitesController {
  constructor(private readonly sites: SitesService) {}

  @Get()
  @Requires("sites.read")
  list(@CurrentPrincipal() p: Principal, @Query() query: unknown) {
    assertTenant(p);
    return this.sites.listSites(p, SiteQuery.parse(query));
  }

  @Get(":id")
  @Requires("sites.read")
  get(@CurrentPrincipal() p: Principal, @Param("id") id: string) {
    assertTenant(p);
    return this.sites.getSite(p, Id.parse(id));
  }

  @Post()
  @Requires("sites.write")
  create(@CurrentPrincipal() p: Principal, @Body() body: unknown, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    return this.sites.createSite(p, SiteInput.parse(body), ctx);
  }

  @Put(":id")
  @Requires("sites.write")
  update(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.sites.updateSite(p, Id.parse(id), SiteInput.parse(body), ctx);
  }

  @Delete(":id")
  @Requires("sites.write")
  remove(@CurrentPrincipal() p: Principal, @Param("id") id: string, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    return this.sites.removeSite(p, Id.parse(id), ctx);
  }

  @Post(":id/restore")
  @HttpCode(200)
  @Requires("sites.write")
  async restore(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    await this.sites.restoreSite(p, Id.parse(id), ctx);
    return { ok: true };
  }

  @Post(":id/posts")
  @Requires("sites.write")
  createPost(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.sites.createPost(p, Id.parse(id), PostInput.parse(body), ctx);
  }

  /** Printable QR posters for the site's checkpoints. */
  @Get(":id/posters")
  @Requires("sites.read")
  posters(@CurrentPrincipal() p: Principal, @Param("id") id: string) {
    assertTenant(p);
    return this.sites.posters(p, Id.parse(id));
  }
}

@ApiTags("sites")
@ForKind("tenant")
@Controller("v1/posts")
export class PostsController {
  constructor(private readonly sites: SitesService) {}

  @Put(":id")
  @Requires("sites.write")
  update(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.sites.updatePost(p, Id.parse(id), PostInput.parse(body), ctx);
  }

  @Delete(":id")
  @Requires("sites.write")
  async remove(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    await this.sites.removePost(p, Id.parse(id), ctx);
    return { ok: true };
  }

  @Post(":id/checkpoints")
  @Requires("sites.write")
  createCheckpoint(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.sites.createCheckpoint(p, Id.parse(id), CheckpointInput.parse(body), ctx);
  }
}

@ApiTags("sites")
@ForKind("tenant")
@Controller("v1/checkpoints")
export class CheckpointsController {
  constructor(private readonly sites: SitesService) {}

  @Put(":id")
  @Requires("sites.write")
  async update(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    await this.sites.updateCheckpoint(p, Id.parse(id), CheckpointUpdate.parse(body), ctx);
    return { ok: true };
  }

  @Delete(":id")
  @Requires("sites.write")
  async remove(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    await this.sites.removeCheckpoint(p, Id.parse(id), ctx);
    return { ok: true };
  }
}

const GeoQuery = z.object({ q: z.string().trim().min(3).max(200) });

/** Address search for the site map. */
@ApiTags("sites")
@ForKind("tenant")
@Controller("v1/geo")
export class GeoController {
  constructor(
    private readonly geocoder: Geocoder,
    private readonly limiter: RateLimitService,
    private readonly tenantDb: TenantDb,
  ) {}

  @Get("search")
  @Requires("sites.write")
  async search(@CurrentPrincipal() p: Principal, @Query() query: unknown) {
    assertTenant(p);
    const { q } = GeoQuery.parse(query);
    await this.limiter.hit("geo", p.tenantId, 60);
    const [t] = await this.tenantDb.run(p.tenantId, (tx) =>
      tx.select({ country: schema.tenants.country }).from(schema.tenants),
    );
    return { enabled: this.geocoder.enabled, results: await this.geocoder.search(q, t?.country) };
  }
}
