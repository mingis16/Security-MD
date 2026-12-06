import { Controller, Get, Query, Res } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import type { FastifyReply } from "fastify";
import {
  assertTenant,
  CurrentPrincipal,
  ForKind,
  type Principal,
  Requires,
} from "../auth/principal.js";
import { sendFile } from "../pay/pay.controller.js";
import { DateQuery, PortalService, RangeQuery } from "./portal.service.js";

/** The client portal (spec §12.3): read-only, scoped to the contact's client's sites. */
@ApiTags("portal")
@ForKind("tenant")
@Controller("v1/portal")
export class PortalController {
  constructor(private readonly portal: PortalService) {}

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
