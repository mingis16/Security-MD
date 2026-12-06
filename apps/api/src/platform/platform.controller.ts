import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
} from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { LoginRequest, MfaVerifyRequest } from "@guardops/shared";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { clearSessionCookies, cookieNames, setSessionCookies } from "../auth/cookies.js";
import {
  AllowWhenSuspended,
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
import { type PlatformLoginResult, PlatformAuthService } from "./platform-auth.service.js";
import {
  CreateTenantRequest,
  ListTenantsQuery,
  PlatformTenantsService,
  SetMessageQuotaRequest,
  SetStatusRequest,
} from "./platform-tenants.service.js";

const MfaToken = z.object({ mfaToken: z.string().min(10) });

@ApiTags("platform")
@Controller("v1/platform/auth")
export class PlatformAuthController {
  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly auth: PlatformAuthService,
    private readonly limiter: RateLimitService,
  ) {}

  private respond(reply: FastifyReply, r: PlatformLoginResult) {
    if (r.next !== "done") return { next: r.next, mfaToken: r.mfaToken };
    setSessionCookies(reply, this.env, "platform", r.session);
    return { next: "done", user: r.user };
  }

  @Public()
  @Post("login")
  @HttpCode(200)
  async login(
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    await this.limiter.hit("platform-login", ctx.ip, 10);
    const { email, password } = LoginRequest.parse(body);
    return this.respond(reply, await this.auth.login(email, password, ctx));
  }

  @Public()
  @Post("mfa/setup")
  @HttpCode(200)
  async mfaSetup(@Body() body: unknown, @ReqCtx() ctx: RequestCtx) {
    await this.limiter.hit("platform-mfa", ctx.ip, 20);
    return this.auth.mfaSetup(MfaToken.parse(body).mfaToken);
  }

  @Public()
  @Post("mfa/confirm")
  @HttpCode(200)
  async mfaConfirm(
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    await this.limiter.hit("platform-mfa", ctx.ip, 20);
    const { mfaToken, code } = MfaVerifyRequest.parse(body);
    return this.respond(reply, await this.auth.mfaConfirm(mfaToken, code, ctx));
  }

  @Public()
  @Post("mfa/verify")
  @HttpCode(200)
  async mfaVerify(
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    await this.limiter.hit("platform-mfa", ctx.ip, 20);
    const { mfaToken, code } = MfaVerifyRequest.parse(body);
    return this.respond(reply, await this.auth.mfaVerify(mfaToken, code, ctx));
  }

  @Public()
  @Post("refresh")
  @HttpCode(200)
  async refresh(
    @Req() req: FastifyRequest,
    @ReqCtx() ctx: RequestCtx,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    await this.limiter.hit("refresh", ctx.ip, 120);
    const token = req.cookies?.[cookieNames("platform").refresh];
    if (!token) throw new AppProblem("UNAUTHENTICATED");
    setSessionCookies(reply, this.env, "platform", await this.auth.refresh(token, ctx));
    return { ok: true };
  }

  @Post("logout")
  @HttpCode(200)
  @ForKind("platform")
  @AllowWhenSuspended()
  async logout(
    @CurrentPrincipal() p: Principal,
    @ReqCtx() ctx: RequestCtx,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    await this.auth.logout(p, ctx);
    clearSessionCookies(reply, this.env, "platform");
    return { ok: true };
  }

  @Get("me")
  @ForKind("platform")
  me(@CurrentPrincipal() p: Principal) {
    return this.auth.me(p);
  }
}

@ApiTags("platform")
@ForKind("platform")
@Controller("v1/platform/tenants")
export class PlatformTenantsController {
  constructor(private readonly tenants: PlatformTenantsService) {}

  @Get()
  @Requires("platform.tenants.read")
  list(@CurrentPrincipal() p: Principal, @Query() query: unknown, @ReqCtx() ctx: RequestCtx) {
    return this.tenants.list(p, ListTenantsQuery.parse(query), ctx);
  }

  @Post()
  @Requires("platform.tenants.write")
  create(@CurrentPrincipal() p: Principal, @Body() body: unknown, @ReqCtx() ctx: RequestCtx) {
    return this.tenants.create(p, CreateTenantRequest.parse(body), ctx);
  }

  @Post(":id/status")
  @HttpCode(200)
  @Requires("platform.tenants.write")
  setStatus(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    return this.tenants.setStatus(p, z.uuid().parse(id), SetStatusRequest.parse(body), ctx);
  }

  @Post(":id/message-quota")
  @HttpCode(200)
  @Requires("platform.tenants.write")
  setMessageQuota(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    return this.tenants.setMessageQuota(
      p,
      z.uuid().parse(id),
      SetMessageQuotaRequest.parse(body),
      ctx,
    );
  }
}
