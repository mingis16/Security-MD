import { Body, Controller, Get, HttpCode, Param, Post, Query } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { PingBatchRequest, TodayQuery } from "@guardops/shared";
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
import { LiveService } from "./live.service.js";
import { TrackingService } from "./tracking.service.js";

const ConsentBody = z.object({ version: z.number().int().min(1).max(100) });

/** The guard app: location during shifts (spec §9.7, §12.1). Bearer token from the phone. */
@ApiTags("me")
@ForKind("tenant")
@Controller("v1/me")
export class MeTrackingController {
  constructor(private readonly tracking: TrackingService) {}

  /**
   * A signed batch of up to 100 points (every 1–5 min while on duty). 200 with "accepted",
   * "duplicate" (already taken in: drop it) or "stopped" (no open shift: stop tracking).
   */
  @Post("pings")
  @HttpCode(200)
  @Requires("self.attendance")
  pings(@CurrentPrincipal() p: Principal, @Body() body: unknown) {
    assertTenant(p);
    return this.tracking.ingest(p, PingBatchRequest.parse(body));
  }

  /** The guard agreed to location sharing during shifts (versioned consent, spec §16). */
  @Post("consents/tracking")
  @HttpCode(200)
  @Requires("self.attendance")
  consent(@CurrentPrincipal() p: Principal, @Body() body: unknown, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    return this.tracking.consent(p, ConsentBody.parse(body).version, ctx);
  }

  /** The guard agreed to the (new) face-photo text, incl. clients seeing clock-in photos (D-093). */
  @Post("consents/photo")
  @HttpCode(200)
  @Requires("self.attendance")
  photoConsent(@CurrentPrincipal() p: Principal, @Body() body: unknown, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    return this.tracking.photoConsent(p, ConsentBody.parse(body).version, ctx);
  }
}

/** Live operations in the admin app (spec §12.2): map, Home numbers, routes, Today. */
@ApiTags("live")
@ForKind("tenant")
@Controller("v1")
export class LiveController {
  constructor(private readonly live: LiveService) {}

  @Get("live/snapshot")
  @Requires("live.view")
  snapshot(@CurrentPrincipal() p: Principal) {
    assertTenant(p);
    return this.live.snapshot(p);
  }

  @Get("live/summary")
  @Requires("live.view")
  summary(@CurrentPrincipal() p: Principal) {
    assertTenant(p);
    return this.live.summary(p);
  }

  @Get("live/route/:assignmentId")
  @Requires("live.view")
  route(@CurrentPrincipal() p: Principal, @Param("assignmentId") id: string) {
    assertTenant(p);
    return this.live.route(p, Id.parse(id));
  }

  @Get("today")
  @Requires("live.view")
  today(@CurrentPrincipal() p: Principal, @Query() q: unknown) {
    assertTenant(p);
    return this.live.today(p, TodayQuery.parse(q));
  }
}
