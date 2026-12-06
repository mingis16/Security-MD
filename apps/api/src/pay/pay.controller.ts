import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  Res,
} from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import {
  AdjustmentInput,
  CancelAdjustmentInput,
  HolidayInput,
  LeaveInput,
  LockPeriodInput,
  PayAnswerInput,
  PayoutDetailsInput,
  PayQuestionInput,
  WaiverInput,
} from "@guardops/shared";
import type { FastifyReply } from "fastify";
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
import type { ExportFile } from "./export-file.js";
import { ListAdjustmentsQuery, ListLeaveQuery, ListPayQuery, PayService } from "./pay.service.js";

const ExportQuery = z.object({
  kind: z.enum(["payroll", "payout"]).default("payroll"),
  format: z.enum(["csv", "xlsx"]).default("xlsx"),
});
const YearQuery = z.object({ year: z.coerce.number().int().min(2000).max(2200) });
const OpenQuery = z.object({ open: z.enum(["0", "1"]).default("1") });
const MyPayQuery = z.object({
  period: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
    .optional(),
});

export function sendFile(reply: FastifyReply, f: ExportFile): Buffer {
  reply.header("content-type", f.contentType);
  reply.header("content-disposition", `attachment; filename="${f.filename}"`);
  reply.header("cache-control", "no-store");
  return f.body;
}

/** Pay (spec §11). Pay is only for OWNER, ADMIN and PAYROLL; leave is marked by operations. */
@ApiTags("pay")
@ForKind("tenant")
@Controller("v1/pay")
export class PayController {
  constructor(private readonly pay: PayService) {}

  // ── months ──
  @Get("periods/:period")
  @Requires("pay.read")
  list(@CurrentPrincipal() p: Principal, @Param("period") period: string, @Query() q: unknown) {
    assertTenant(p);
    return this.pay.list(p, period, ListPayQuery.parse(q));
  }

  @Get("periods/:period/preview")
  @Requires("pay.write")
  preview(@CurrentPrincipal() p: Principal, @Param("period") period: string) {
    assertTenant(p);
    return this.pay.preview(p, period);
  }

  @Post("periods/:period/lock")
  @HttpCode(200)
  @Requires("pay.write")
  lock(
    @CurrentPrincipal() p: Principal,
    @Param("period") period: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    LockPeriodInput.parse(body);
    return this.pay.lock(p, period, ctx);
  }

  @Get("periods/:period/staff/:userId")
  @Requires("pay.read")
  guardMonth(
    @CurrentPrincipal() p: Principal,
    @Param("period") period: string,
    @Param("userId") userId: string,
  ) {
    assertTenant(p);
    return this.pay.guardMonth(p, period, Id.parse(userId));
  }

  @Get("periods/:period/export")
  @Requires("pay.export")
  async export(
    @CurrentPrincipal() p: Principal,
    @Param("period") period: string,
    @Query() q: unknown,
    @ReqCtx() ctx: RequestCtx,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    assertTenant(p);
    const { kind, format } = ExportQuery.parse(q);
    const f =
      kind === "payout"
        ? await this.pay.exportPayout(p, period, format, ctx)
        : await this.pay.exportPayroll(p, period, format, ctx);
    return sendFile(reply, f);
  }

  @Get("payslips/:id/pdf")
  @Requires("pay.read")
  async payslip(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    assertTenant(p);
    return sendFile(reply, await this.pay.payslipFile(p, Id.parse(id), false));
  }

  // ── leave ──
  @Get("leave")
  @Requires("staff.read")
  listLeave(@CurrentPrincipal() p: Principal, @Query() q: unknown) {
    assertTenant(p);
    return this.pay.listLeave(p, ListLeaveQuery.parse(q));
  }

  @Post("leave")
  @Requires("schedule.write")
  addLeave(@CurrentPrincipal() p: Principal, @Body() body: unknown, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    return this.pay.addLeave(p, LeaveInput.parse(body), ctx);
  }

  @Delete("leave/:id")
  @Requires("schedule.write")
  cancelLeave(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.pay.cancelLeave(p, Id.parse(id), ctx);
  }

  // ── public holidays ──
  @Get("holidays")
  @Requires("company.read")
  holidays(@CurrentPrincipal() p: Principal, @Query() q: unknown) {
    assertTenant(p);
    return this.pay.listHolidays(p, YearQuery.parse(q).year);
  }

  @Post("holidays")
  @Requires("company.write")
  addHoliday(@CurrentPrincipal() p: Principal, @Body() body: unknown, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    return this.pay.addHoliday(p, HolidayInput.parse(body), ctx);
  }

  @Delete("holidays/:id")
  @Requires("company.write")
  removeHoliday(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.pay.removeHoliday(p, Id.parse(id), ctx);
  }

  // ── adjustments ──
  @Get("adjustments")
  @Requires("pay.read")
  adjustments(@CurrentPrincipal() p: Principal, @Query() q: unknown) {
    assertTenant(p);
    return this.pay.listAdjustments(p, ListAdjustmentsQuery.parse(q));
  }

  @Post("adjustments")
  @Requires("pay.write")
  addAdjustment(
    @CurrentPrincipal() p: Principal,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.pay.addAdjustment(p, AdjustmentInput.parse(body), ctx);
  }

  @Post("adjustments/:id/cancel")
  @HttpCode(200)
  @Requires("pay.write")
  cancelAdjustment(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.pay.cancelAdjustment(
      p,
      Id.parse(id),
      CancelAdjustmentInput.parse(body).reason,
      ctx,
    );
  }

  // ── waivers ──
  @Post("waivers")
  @Requires("pay.write")
  addWaiver(@CurrentPrincipal() p: Principal, @Body() body: unknown, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    return this.pay.addWaiver(p, WaiverInput.parse(body), ctx);
  }

  @Post("waivers/:id/revoke")
  @HttpCode(200)
  @Requires("pay.write")
  revokeWaiver(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.pay.revokeWaiver(p, Id.parse(id), ctx);
  }

  // ── payout details ──
  @Get("staff/:userId/payout")
  @Requires("pay.read")
  payout(@CurrentPrincipal() p: Principal, @Param("userId") userId: string) {
    assertTenant(p);
    return this.pay.getPayout(p, Id.parse(userId));
  }

  @Put("staff/:userId/payout")
  @Requires("pay.write")
  setPayout(
    @CurrentPrincipal() p: Principal,
    @Param("userId") userId: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.pay.setPayout(p, Id.parse(userId), PayoutDetailsInput.parse(body), ctx);
  }

  // ── questions from guards ──
  @Get("questions")
  @Requires("pay.read")
  questions(@CurrentPrincipal() p: Principal, @Query() q: unknown) {
    assertTenant(p);
    return this.pay.listQuestions(p, OpenQuery.parse(q).open === "1");
  }

  @Post("questions/:id/answer")
  @HttpCode(200)
  @Requires("pay.write")
  answer(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.pay.answerQuestion(p, Id.parse(id), PayAnswerInput.parse(body).answer, ctx);
  }
}

/** A guard's own pay: this month so far, past payslips, "Ask about my pay" (spec §11.5). */
@ApiTags("pay")
@ForKind("tenant")
@Controller("v1/me")
export class MyPayController {
  constructor(private readonly pay: PayService) {}

  @Get("pay")
  @Requires("self.pay")
  myPay(@CurrentPrincipal() p: Principal, @Query() q: unknown) {
    assertTenant(p);
    return this.pay.myPay(p, MyPayQuery.parse(q).period);
  }

  @Get("payslips/:id/pdf")
  @Requires("self.pay")
  async myPayslip(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    assertTenant(p);
    return sendFile(reply, await this.pay.payslipFile(p, Id.parse(id), true));
  }

  @Post("pay/questions")
  @Requires("self.pay")
  ask(@CurrentPrincipal() p: Principal, @Body() body: unknown, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    return this.pay.askQuestion(p, PayQuestionInput.parse(body), ctx);
  }
}
