import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { type AppConfig, ClockBatchRequest, SelfieUploadRequest } from "@guardops/shared";
import { z } from "zod";
import {
  assertTenant,
  CurrentPrincipal,
  ForKind,
  type Principal,
  Public,
  Requires,
} from "../auth/principal.js";
import { Id } from "../common/validation.js";
import { ENV, type Env } from "../config/env.js";
import { AttendanceService } from "./attendance.service.js";

/** The guard app: today's shift, clocking, selfies, help (spec §12.1). Bearer token from the phone. */
@ApiTags("me")
@ForKind("tenant")
@Controller("v1/me")
export class MeAttendanceController {
  constructor(private readonly attendance: AttendanceService) {}

  @Get("today")
  @Requires("self.attendance")
  today(@CurrentPrincipal() p: Principal) {
    assertTenant(p);
    return this.attendance.today(p);
  }

  /**
   * The offline queue sends here: up to 50 signed events at once. Always 200 with one result per
   * event; "duplicate" means it was stored before (drop it from the queue).
   */
  @Post("clock")
  @HttpCode(200)
  @Requires("self.attendance")
  clock(@CurrentPrincipal() p: Principal, @Body() body: unknown) {
    assertTenant(p);
    return this.attendance.ingest(p, ClockBatchRequest.parse(body));
  }

  /** A short-lived link to upload one selfie straight to private storage (spec §9.4). */
  @Post("selfies")
  @HttpCode(200)
  @Requires("self.attendance")
  selfie(@CurrentPrincipal() p: Principal, @Body() body: unknown) {
    assertTenant(p);
    return this.attendance.selfieUploadUrl(p, SelfieUploadRequest.parse(body).photoId);
  }

  @Get("help")
  @Requires("self.attendance")
  help(@CurrentPrincipal() p: Principal) {
    assertTenant(p);
    return this.attendance.help(p);
  }
}

const BeforeQuery = z.object({ before: z.coerce.date().optional() });
const SosQuery = z.object({ hours: z.coerce.number().int().min(1).max(168).default(24) });

@ApiTags("attendance")
@ForKind("tenant")
@Controller("v1")
export class AttendanceAdminController {
  constructor(private readonly attendance: AttendanceService) {}

  /** A guard's clock-ins with selfie and reasons (guard profile → Clock-ins). */
  @Get("staff/:id/attendance")
  @Requires("staff.read", "attendance.review")
  forGuard(@CurrentPrincipal() p: Principal, @Param("id") id: string, @Query() q: unknown) {
    assertTenant(p);
    return this.attendance.forGuard(p, Id.parse(id), BeforeQuery.parse(q).before);
  }

  @Get("attendance/sos")
  @Requires("live.view")
  sos(@CurrentPrincipal() p: Principal, @Query() q: unknown) {
    assertTenant(p);
    return this.attendance.recentSos(p, SosQuery.parse(q).hours);
  }
}

/** Public: the phone checks this before sign-in, so an outdated app is told to update (spec §12.1). */
@ApiTags("app")
@Controller("v1/app")
export class AppConfigController {
  constructor(@Inject(ENV) private readonly env: Env) {}

  @Public()
  @Get("config")
  config(): AppConfig {
    return {
      minGuardAppVersion: this.env.MIN_GUARD_APP_VERSION,
      serverTime: new Date().toISOString(),
    };
  }
}
