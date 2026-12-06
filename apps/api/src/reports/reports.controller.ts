import { Controller, Get, Query, Res } from "@nestjs/common";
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
import { ReportQuery, ReportsService } from "./reports.service.js";

/** Reports (spec §12.2): attendance, lateness, patrols and hours by site, client or guard. */
@ApiTags("reports")
@ForKind("tenant")
@Controller("v1/reports")
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Get("attendance")
  @Requires("reports.read")
  async attendance(
    @CurrentPrincipal() p: Principal,
    @Query() q: unknown,
    @ReqCtx() ctx: RequestCtx,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    assertTenant(p);
    const query = ReportQuery.parse(q);
    if (query.format === "json") return this.reports.attendance(p, query);
    return sendFile(reply, await this.reports.exportAttendance(p, query, ctx));
  }
}
