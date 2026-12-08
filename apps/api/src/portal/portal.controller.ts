import { Body, Controller, Get, Put, Query, Res } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import type { FastifyReply } from "fastify";
import {
  assertTenant,
  CurrentPrincipal,
  ForKind,
  type Principal,
  ReqCtx,
  type RequestCtx,
  Requires,
} from "../auth/principal.js";
import { sendFile } from "../pay/pay.controller.js";
import { DateQuery, PortalService, RangeQuery } from "./portal.service.js";
import { DailyReportSwitch, ReportEmailsService } from "./report-emails.service.js";

/** The client portal (spec §12.3): read-only, scoped to the contact's client's sites. */
@ApiTags("portal")
@ForKind("tenant")
@Controller("v1/portal")
export class PortalController {
  constructor(
    private readonly portal: PortalService,
    private readonly emails: ReportEmailsService,
  ) {}

  /** The contact's own morning-report email setting (D-121). */
  @Get("emails")
  @Requires("portal.view")
  myEmails(@CurrentPrincipal() p: Principal) {
    assertTenant(p);
    return this.emails.mine(p);
  }

  @Put("emails")
  @Requires("portal.view")
  setMyEmails(@CurrentPrincipal() p: Principal, @Body() body: unknown, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    return this.emails.set(p, p.userId, DailyReportSwitch.parse(body).dailyReport, ctx);
  }

  @Get("overview")
  @Requires("portal.view")
  overview(@CurrentPrincipal() p: Principal) {
    assertTenant(p);
    return this.portal.overview(p);
  }

  @Get("history")
  @Requires("portal.view")
  history(@CurrentPrincipal() p: Principal, @Query() q: unknown) {
    assertTenant(p);
    return this.portal.history(p, RangeQuery.parse(q));
  }

  @Get("issues")
  @Requires("portal.view")
  issues(@CurrentPrincipal() p: Principal, @Query() q: unknown) {
    assertTenant(p);
    return this.portal.issues(p, RangeQuery.parse(q));
  }

  @Get("report.pdf")
  @Requires("portal.view")
  async report(
    @CurrentPrincipal() p: Principal,
    @Query() q: unknown,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    assertTenant(p);
    return sendFile(reply, await this.portal.reportPdf(p, DateQuery.parse(q).date));
  }
}
