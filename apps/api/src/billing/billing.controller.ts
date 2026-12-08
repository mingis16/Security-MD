import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Res } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import {
  COOKIE_CSRF,
  GenerateInvoiceRequest,
  ImpersonateInput,
  PlanInput,
  PlatformBillingSettingsInput,
  RecordPaymentInput,
  SetInvoiceLinesRequest,
  SetOverridesRequest,
  SetPlanRequest,
  SetTermsRequest,
  VoidInvoiceInput,
} from "@guardops/shared";
import type { FastifyReply } from "fastify";
import { z } from "zod";
import { cookieNames } from "../auth/cookies.js";
import { randomToken } from "../auth/crypto/secrets.js";
import {
  AllowWhenImpersonating,
  AllowWhenSuspended,
  assertTenant,
  CurrentPrincipal,
  ForKind,
  type Principal,
  Public,
  ReqCtx,
  type RequestCtx,
  Requires,
} from "../auth/principal.js";
import { RateLimitService } from "../auth/rate-limit.service.js";
import { AppProblem } from "../common/problem.filter.js";
import { ENV, type Env } from "../config/env.js";
import { sendFile } from "../pay/pay.controller.js";
import { BillingService } from "./billing.service.js";
import { ImpersonationService } from "./impersonation.service.js";
import { PlatformBillingService } from "./platform-billing.service.js";
import { PlatformHealthService } from "./platform-health.service.js";

const Id = z.uuid();
const Code = z.object({ code: z.string().min(20).max(300) });
const PlanCodeParam = z.string().regex(/^[a-z][a-z0-9_-]{1,31}$/);
const InvoicesQuery = z.object({ status: z.enum(["draft", "issued", "paid", "void"]).optional() });
const ArchiveBody = z.object({ archived: z.boolean() });

/** Settings → Plan & billing (company owners and admins). */
@ApiTags("billing")
@ForKind("tenant")
@Controller("v1/billing")
export class BillingController {
  constructor(private readonly billing: BillingService) {}

  @Get()
  @Requires("billing.read")
  overview(@CurrentPrincipal() p: Principal) {
    assertTenant(p);
    return this.billing.overview(p);
  }

  @Get("invoices/:id/pdf")
  @Requires("billing.read")
  async pdf(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    assertTenant(p);
    const f = await this.billing.pdf(p, Id.parse(id));
    return sendFile(reply, { filename: f.filename, contentType: "application/pdf", body: f.pdf });
  }
}

/** Support "view as company" — the company side: open with the one-time code, and end it. */
@ApiTags("auth")
@Controller("v1/auth/support-view")
export class SupportViewController {
  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly imp: ImpersonationService,
    private readonly limiter: RateLimitService,
  ) {}

  /** Swaps the one-time code (from the console link) for a read-only session cookie. */
  @Public()
  @Post()
  @HttpCode(200)
  async open(
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    await this.limiter.hit("support-view", ctx.ip, 20);
    const { accessToken, expiresAt } = await this.imp.consume(Code.parse(body).code);
    const n = cookieNames("tenant");
    const maxAge = Math.max(1, Math.floor((expiresAt.getTime() - Date.now()) / 1000));
    const base = {
      secure: this.env.COOKIE_SECURE,
      sameSite: "lax" as const,
      ...(this.env.COOKIE_DOMAIN ? { domain: this.env.COOKIE_DOMAIN } : {}),
    };
    void reply.setCookie(n.access, accessToken, { ...base, httpOnly: true, path: "/", maxAge });
    // No refresh cookie: the view ends when its time is up.
    void reply.clearCookie(n.refresh, { ...base, path: n.refreshPath });
    void reply.setCookie(COOKIE_CSRF, randomToken(24), {
      ...base,
      httpOnly: false,
      path: "/",
      maxAge,
    });
    return { ok: true, expiresAt: expiresAt.toISOString() };
  }

  /** "End" in the banner. */
  @Post("end")
  @HttpCode(200)
  @ForKind("tenant")
  @AllowWhenImpersonating()
  @AllowWhenSuspended()
  async end(
    @CurrentPrincipal() p: Principal,
    @ReqCtx() ctx: RequestCtx,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    assertTenant(p);
    if (!p.impersonationId) throw new AppProblem("FORBIDDEN");
    const r = await this.imp.end(p.tenantId, p.impersonationId, "support", ctx);
    void reply.clearCookie(cookieNames("tenant").access, {
      secure: this.env.COOKIE_SECURE,
      sameSite: "lax",
      path: "/",
      ...(this.env.COOKIE_DOMAIN ? { domain: this.env.COOKIE_DOMAIN } : {}),
    });
    return r;
  }
}

/** Platform console → plans, company billing, invoices, settings, support view, health. */
@ApiTags("platform")
@ForKind("platform")
@Controller("v1/platform")
export class PlatformBillingController {
  constructor(
    private readonly billing: PlatformBillingService,
    private readonly imp: ImpersonationService,
    private readonly health: PlatformHealthService,
  ) {}

  // plans
  @Get("plans")
  @Requires("platform.billing.read")
  plans(@CurrentPrincipal() p: Principal, @ReqCtx() ctx: RequestCtx) {
    return this.billing.plans(p, ctx);
  }

  @Post("plans")
  @Requires("platform.billing.write")
  createPlan(@CurrentPrincipal() p: Principal, @Body() body: unknown, @ReqCtx() ctx: RequestCtx) {
    return this.billing.savePlan(p, PlanInput.parse(body), "create", ctx);
  }

  @Post("plans/:code")
  @HttpCode(200)
  @Requires("platform.billing.write")
  updatePlan(
    @CurrentPrincipal() p: Principal,
    @Param("code") code: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    const input = PlanInput.parse({ ...(body as object), code: PlanCodeParam.parse(code) });
    return this.billing.savePlan(p, input, "update", ctx);
  }

  @Post("plans/:code/archive")
  @HttpCode(200)
  @Requires("platform.billing.write")
  archivePlan(
    @CurrentPrincipal() p: Principal,
    @Param("code") code: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    return this.billing.setPlanArchived(
      p,
      PlanCodeParam.parse(code),
      ArchiveBody.parse(body).archived,
      ctx,
    );
  }

  // one company
  @Get("tenants/:id/billing")
  @Requires("platform.billing.read")
  company(@CurrentPrincipal() p: Principal, @Param("id") id: string, @ReqCtx() ctx: RequestCtx) {
    return this.billing.company(p, Id.parse(id), ctx);
  }

  @Post("tenants/:id/plan")
  @HttpCode(200)
  @Requires("platform.billing.write")
  setPlan(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    return this.billing.setPlan(p, Id.parse(id), SetPlanRequest.parse(body), ctx);
  }

  @Post("tenants/:id/plan-overrides")
  @HttpCode(200)
  @Requires("platform.billing.write")
  setOverrides(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    return this.billing.setOverrides(p, Id.parse(id), SetOverridesRequest.parse(body), ctx);
  }

  @Post("tenants/:id/billing-terms")
  @HttpCode(200)
  @Requires("platform.billing.write")
  setTerms(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    return this.billing.setTerms(p, Id.parse(id), SetTermsRequest.parse(body), ctx);
  }

  @Post("tenants/:id/invoices")
  @Requires("platform.billing.write")
  generate(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    return this.billing.generate(p, Id.parse(id), GenerateInvoiceRequest.parse(body), ctx);
  }

  @Post("tenants/:id/support-view")
  @Requires("platform.impersonate")
  startSupportView(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    return this.imp.start(p, Id.parse(id), ImpersonateInput.parse(body ?? {}), ctx);
  }

  @Post("tenants/:id/support-view/:sid/end")
  @HttpCode(200)
  @Requires("platform.impersonate")
  endSupportView(@Param("id") id: string, @Param("sid") sid: string, @ReqCtx() ctx: RequestCtx) {
    return this.imp.end(Id.parse(id), Id.parse(sid), "platform", ctx);
  }

  // invoices
  @Get("invoices")
  @Requires("platform.billing.read")
  invoices(@CurrentPrincipal() p: Principal, @Query() q: unknown, @ReqCtx() ctx: RequestCtx) {
    return this.billing.invoices(p, InvoicesQuery.parse(q), ctx);
  }

  @Post("invoices/:id/lines")
  @HttpCode(200)
  @Requires("platform.billing.write")
  setLines(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    return this.billing.setLines(p, Id.parse(id), SetInvoiceLinesRequest.parse(body), ctx);
  }

  @Post("invoices/:id/issue")
  @HttpCode(200)
  @Requires("platform.billing.write")
  issue(@CurrentPrincipal() p: Principal, @Param("id") id: string, @ReqCtx() ctx: RequestCtx) {
    return this.billing.issue(p, Id.parse(id), ctx);
  }

  @Post("invoices/:id/payments")
  @Requires("platform.billing.write")
  pay(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    return this.billing.recordPayment(p, Id.parse(id), RecordPaymentInput.parse(body), ctx);
  }

  @Post("invoices/:id/void")
  @HttpCode(200)
  @Requires("platform.billing.write")
  void(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    return this.billing.void(p, Id.parse(id), VoidInvoiceInput.parse(body).reason, ctx);
  }

  @Get("invoices/:id/pdf")
  @Requires("platform.billing.read")
  async pdf(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @ReqCtx() ctx: RequestCtx,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const r = await this.billing.pdf(p, Id.parse(id), ctx);
    return sendFile(reply, {
      filename: `${r.invoice.number ?? `draft-${r.invoice.year}-${r.invoice.month}`}.pdf`,
      contentType: "application/pdf",
      body: r.pdf,
    });
  }

  // settings & health
  @Get("settings/billing")
  @Requires("platform.billing.read")
  settings(@CurrentPrincipal() p: Principal, @ReqCtx() ctx: RequestCtx) {
    return this.billing.settings(p, ctx);
  }

  @Post("settings/billing")
  @HttpCode(200)
  @Requires("platform.billing.write")
  saveSettings(@CurrentPrincipal() p: Principal, @Body() body: unknown, @ReqCtx() ctx: RequestCtx) {
    return this.billing.saveSettings(p, PlatformBillingSettingsInput.parse(body), ctx);
  }

  @Get("health")
  @Requires("platform.health.read")
  platformHealth(@CurrentPrincipal() p: Principal, @ReqCtx() ctx: RequestCtx) {
    return this.health.health(p, ctx);
  }
}
