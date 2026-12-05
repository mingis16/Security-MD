import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import {
  type AppConfig,
  BulkApproveRequest,
  ClockBatchRequest,
  CorrectionRequest,
  IntegrityReport,
  ReferencePhotoRequest,
  ReferencePhotoReviewRequest,
  ReviewRequest,
  SelfieUploadRequest,
  VERIFICATION_REASONS,
  VoiceUploadRequest,
} from "@guardops/shared";
import { z } from "zod";
import {
  assertTenant,
  CurrentPrincipal,
  ForKind,
  type Principal,
  Public,
  ReqCtx,
  type RequestCtx,
  Requires,
} from "../auth/principal.js";
import { Id } from "../common/validation.js";
import { ENV, type Env } from "../config/env.js";
import { AttendanceService } from "./attendance.service.js";
import { CorrectionsService } from "./corrections.service.js";
import { IntegrityService } from "./integrity.service.js";
import { ReviewService } from "./review.service.js";

/** The guard app: today's shift, clocking, selfies, help (spec §12.1). Bearer token from the phone. */
@ApiTags("me")
@ForKind("tenant")
@Controller("v1/me")
export class MeAttendanceController {
  constructor(
    private readonly attendance: AttendanceService,
    private readonly integrity: IntegrityService,
  ) {}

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

  /** A short-lived link to upload one patrol voice note (only kept if the company turned them on). */
  @Post("voice-notes")
  @HttpCode(200)
  @Requires("self.attendance")
  voiceNote(@CurrentPrincipal() p: Principal, @Body() body: unknown) {
    assertTenant(p);
    return this.attendance.voiceUploadUrl(p, VoiceUploadRequest.parse(body).voiceId);
  }

  @Get("help")
  @Requires("self.attendance")
  help(@CurrentPrincipal() p: Principal) {
    assertTenant(p);
    return this.attendance.help(p);
  }

  /** The registered face photo (Phase 4): upload via POST /v1/me/selfies first, then send this. */
  @Post("reference-photo")
  @HttpCode(200)
  @Requires("self.attendance")
  referencePhoto(
    @CurrentPrincipal() p: Principal,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.attendance.submitReferencePhoto(p, ReferencePhotoRequest.parse(body), ctx);
  }

  /** A one-time challenge for the next phone integrity check (valid 10 minutes). */
  @Post("integrity/nonce")
  @HttpCode(200)
  @Requires("self.attendance")
  integrityNonce(@CurrentPrincipal() p: Principal) {
    assertTenant(p);
    return this.integrity.nonce(p);
  }

  @Post("integrity")
  @HttpCode(200)
  @Requires("self.attendance")
  integrityReport(
    @CurrentPrincipal() p: Principal,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.integrity.report(p, IntegrityReport.parse(body), ctx);
  }
}

const BeforeQuery = z.object({ before: z.coerce.date().optional() });
const SosQuery = z.object({ hours: z.coerce.number().int().min(1).max(168).default(24) });
const QueueQuery = z.object({
  site: Id.optional(),
  reason: z.enum(VERIFICATION_REASONS).optional(),
  kind: z.enum(["flagged", "sampled"]).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  before: z.coerce.date().optional(),
});

@ApiTags("attendance")
@ForKind("tenant")
@Controller("v1")
export class AttendanceAdminController {
  constructor(
    private readonly attendance: AttendanceService,
    private readonly reviews: ReviewService,
    private readonly corrections: CorrectionsService,
  ) {}

  /** "Needs checking": flagged and randomly picked clock-ins, plus registered photos to confirm. */
  @Get("review-queue")
  @Requires("attendance.review")
  queue(@CurrentPrincipal() p: Principal, @Query() q: unknown) {
    assertTenant(p);
    const f = QueueQuery.parse(q);
    return this.reviews.queue(p, { ...f, siteId: f.site });
  }

  @Get("review-queue/count")
  @Requires("attendance.review")
  queueCount(@CurrentPrincipal() p: Principal) {
    assertTenant(p);
    return this.reviews.count(p);
  }

  @Get("attendance/events/:id")
  @Requires("attendance.review")
  event(@CurrentPrincipal() p: Principal, @Param("id") id: string) {
    assertTenant(p);
    return this.reviews.detail(p, Id.parse(id));
  }

  @Post("attendance/events/:id/review")
  @HttpCode(200)
  @Requires("attendance.review")
  review(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.reviews.review(p, Id.parse(id), ReviewRequest.parse(body), ctx);
  }

  @Post("attendance/reviews")
  @HttpCode(200)
  @Requires("attendance.review")
  bulkApprove(@CurrentPrincipal() p: Principal, @Body() body: unknown, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    const b = BulkApproveRequest.parse(body);
    return this.reviews.bulkApprove(p, b.eventIds, b.note, ctx);
  }

  @Get("staff/:id/reference-photo")
  @Requires("staff.read", "attendance.review")
  referencePhoto(@CurrentPrincipal() p: Principal, @Param("id") id: string) {
    assertTenant(p);
    return this.reviews.referencePhoto(p, Id.parse(id));
  }

  @Post("staff/:id/reference-photo/review")
  @HttpCode(200)
  @Requires("staff.read", "attendance.review")
  reviewReference(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.reviews.reviewReference(
      p,
      Id.parse(id),
      ReferencePhotoReviewRequest.parse(body),
      ctx,
    );
  }

  /** Original and corrected times for one shift, with every correction and who made it. */
  @Get("assignments/:id/attendance")
  @Requires("attendance.review")
  assignmentAttendance(@CurrentPrincipal() p: Principal, @Param("id") id: string) {
    assertTenant(p);
    return this.corrections.detail(p, Id.parse(id));
  }

  /** Fix times (owners, admins, ops managers — DECISIONS D-042). Always with a reason. */
  @Post("assignments/:id/corrections")
  @Requires("attendance.correct")
  correct(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.corrections.correct(p, Id.parse(id), CorrectionRequest.parse(body), ctx);
  }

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
