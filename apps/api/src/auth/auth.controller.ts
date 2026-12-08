import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
  Res,
} from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import {
  GuardActivateRequest,
  GuardPinLoginRequest,
  LoginRequest,
  MfaVerifyRequest,
  RefreshRequest,
} from "@guardops/shared";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { AppProblem } from "../common/problem.filter.js";
import { ENV, type Env } from "../config/env.js";
import { type LoginResult, AuthService } from "./auth.service.js";
import { clearSessionCookies, cookieNames, setSessionCookies } from "./cookies.js";
import { GuardAuthService } from "./guard-auth.service.js";
import { ImpersonationService } from "../billing/impersonation.service.js";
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
} from "./principal.js";
import { RateLimitService } from "./rate-limit.service.js";
import { SessionsService } from "./sessions.service.js";

const MfaSetupRequest = z.object({ mfaToken: z.string().min(10) });
const SessionIdParam = z.uuid();

/** Agency staff (web) and guard (phone) sign-in. Platform staff use /v1/platform/auth. */
@ApiTags("auth")
@Controller("v1/auth")
export class AuthController {
  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly auth: AuthService,
    private readonly guardAuth: GuardAuthService,
    private readonly sessions: SessionsService,
    private readonly limiter: RateLimitService,
    private readonly imp: ImpersonationService,
  ) {}

  /** Sends web clients their session in httpOnly cookies; the body says what happens next. */
  private respond(reply: FastifyReply, result: LoginResult) {
    if (result.next !== "done") return { next: result.next, mfaToken: result.mfaToken };
    setSessionCookies(reply, this.env, "tenant", result.session);
    return { next: "done", user: result.user };
  }

  @Public()
  @Post("login")
  @HttpCode(200)
  async login(
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    await this.limiter.hit("login", ctx.ip, 20);
    const { email, password } = LoginRequest.parse(body);
    await this.limiter.hit("login-email", email, 10);
    return this.respond(reply, await this.auth.login(email, password, ctx));
  }

  @Public()
  @Post("mfa/setup")
  @HttpCode(200)
  async mfaSetup(@Body() body: unknown, @ReqCtx() ctx: RequestCtx) {
    await this.limiter.hit("mfa", ctx.ip, 20);
    return this.auth.mfaSetup(MfaSetupRequest.parse(body).mfaToken);
  }

  @Public()
  @Post("mfa/confirm")
  @HttpCode(200)
  async mfaConfirm(
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    await this.limiter.hit("mfa", ctx.ip, 20);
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
    await this.limiter.hit("mfa", ctx.ip, 20);
    const { mfaToken, code } = MfaVerifyRequest.parse(body);
    return this.respond(reply, await this.auth.mfaVerify(mfaToken, code, ctx));
  }

  /**
   * New access token from a refresh token. Web: the refresh cookie (rotated, set again).
   * Guard app: `{ refreshToken }` in the body, new tokens in the response body.
   */
  @Public()
  @Post("refresh")
  @HttpCode(200)
  async refresh(
    @Body() body: unknown,
    @Req() req: FastifyRequest,
    @ReqCtx() ctx: RequestCtx,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    await this.limiter.hit("refresh", ctx.ip, 120);
    const fromBody = RefreshRequest.parse(body ?? {}).refreshToken;
    const token = fromBody ?? req.cookies?.[cookieNames("tenant").refresh];
    if (!token) throw new AppProblem("UNAUTHENTICATED");
    const issued = await this.sessions.rotate(token, ctx);
    if (fromBody) {
      return { accessToken: issued.accessToken, refreshToken: issued.refreshToken, expiresIn: 900 };
    }
    setSessionCookies(reply, this.env, "tenant", issued);
    return { ok: true };
  }

  @Post("logout")
  @HttpCode(200)
  @AllowWhenSuspended()
  @AllowWhenImpersonating()
  async logout(
    @CurrentPrincipal() p: Principal,
    @ReqCtx() ctx: RequestCtx,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    // Signing out of a support view ends it; there is no real session to revoke.
    if (p.impersonationId && p.tenantId)
      await this.imp.end(p.tenantId, p.impersonationId, "support", ctx);
    else await this.auth.logout(p, ctx);
    clearSessionCookies(reply, this.env, "tenant");
    return { ok: true };
  }

  @Get("me")
  @ForKind("tenant")
  me(@CurrentPrincipal() p: Principal) {
    assertTenant(p);
    return this.auth.me(p);
  }

  /** Spec §16: "session list and revocation". */
  @Get("sessions")
  @ForKind("tenant")
  listSessions(@CurrentPrincipal() p: Principal) {
    assertTenant(p);
    return this.auth.listSessions(p);
  }

  @Delete("sessions/:id")
  @ForKind("tenant")
  @AllowWhenSuspended()
  async revokeSession(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    await this.auth.revokeSession(p, SessionIdParam.parse(id), ctx);
    return { ok: true };
  }

  // ── Guard phone app ────────────────────────────────────────────────────────────────────────────

  @Public()
  @Post("guard/activate")
  @HttpCode(200)
  async activate(@Body() body: unknown, @ReqCtx() ctx: RequestCtx) {
    await this.limiter.hit("activate", ctx.ip, 10);
    const s = await this.guardAuth.activate(GuardActivateRequest.parse(body), ctx);
    return {
      accessToken: s.accessToken,
      refreshToken: s.refreshToken,
      expiresIn: 900,
      tenantId: s.tenantId,
      deviceId: s.deviceId,
      user: s.user,
    };
  }

  @Public()
  @Post("guard/login")
  @HttpCode(200)
  async pinLogin(@Body() body: unknown, @ReqCtx() ctx: RequestCtx) {
    await this.limiter.hit("pin", ctx.ip, 30);
    const { tenantId, deviceId, pin } = GuardPinLoginRequest.parse(body);
    const s = await this.guardAuth.pinLogin(tenantId, deviceId, pin, ctx);
    return {
      accessToken: s.accessToken,
      refreshToken: s.refreshToken,
      expiresIn: 900,
      user: s.user,
    };
  }
}
