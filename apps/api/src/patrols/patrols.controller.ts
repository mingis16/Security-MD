import { Controller, Get, Header, HttpCode, Param, Post, Query } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { PatrolIssuesQuery, PatrolRangeQuery, PatrolSummaryQuery } from "@guardops/shared";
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
import { Id } from "../common/validation.js";
import { PatrolsAdminService } from "./patrols-admin.service.js";

const AlertsQuery = z.object({ open: z.enum(["1", "0"]).default("1") });

/** Patrol pages in the admin app (spec §10.6). Owners, admins, ops managers and supervisors. */
@ApiTags("patrols")
@ForKind("tenant")
@Controller("v1")
export class PatrolsController {
  constructor(private readonly patrols: PatrolsAdminService) {}

  @Get("patrols/shifts")
  @Requires("live.view")
  shifts(@CurrentPrincipal() p: Principal, @Query() q: unknown) {
    assertTenant(p);
    return this.patrols.shifts(p, PatrolRangeQuery.parse(q));
  }

  @Get("patrols/shifts/:assignmentId")
  @Requires("live.view")
  detail(@CurrentPrincipal() p: Principal, @Param("assignmentId") id: string) {
    assertTenant(p);
    return this.patrols.detail(p, Id.parse(id));
  }

  @Get("patrols/summary")
  @Requires("live.view")
  summary(@CurrentPrincipal() p: Principal, @Query() q: unknown) {
    assertTenant(p);
    const s = PatrolSummaryQuery.parse(q);
    return this.patrols.summary(p, PatrolRangeQuery.parse(q), s.by, s.tz);
  }

  @Get("patrols/issues")
  @Requires("live.view")
  issues(@CurrentPrincipal() p: Principal, @Query() q: unknown) {
    assertTenant(p);
    const f = PatrolIssuesQuery.parse(q);
    return this.patrols.issues(p, PatrolRangeQuery.parse(q), f.type, f.before);
  }

  @Get("patrols/export.csv")
  @Requires("live.view", "reports.read")
  @Header("content-type", "text/csv; charset=utf-8")
  @Header("content-disposition", 'attachment; filename="patrols.csv"')
  exportCsv(@CurrentPrincipal() p: Principal, @Query() q: unknown) {
    assertTenant(p);
    return this.patrols.exportCsv(p, PatrolRangeQuery.parse(q));
  }

  @Get("alerts")
  @Requires("live.view")
  alerts(@CurrentPrincipal() p: Principal, @Query() q: unknown) {
    assertTenant(p);
    return this.patrols.alerts(p, AlertsQuery.parse(q).open === "1");
  }

  @Post("alerts/:id/resolve")
  @HttpCode(200)
  @Requires("alerts.manage")
  resolve(@CurrentPrincipal() p: Principal, @Param("id") id: string, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    return this.patrols.resolveAlert(p, Id.parse(id), ctx);
  }
}
