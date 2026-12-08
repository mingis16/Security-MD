import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
} from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { AcceptInviteRequest, InviteRequest } from "@guardops/shared";
import { z } from "zod";
import { GuardAuthService } from "../auth/guard-auth.service.js";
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
import { RateLimitService } from "../auth/rate-limit.service.js";
import { DailyReportSwitch, ReportEmailsService } from "../portal/report-emails.service.js";
import { InvitationsService } from "./invitations.service.js";
import { ListUsersQuery, UpdateUserRequest, UsersService } from "./users.service.js";

const Id = z.uuid();
const TokenBody = z.object({ token: z.string().min(20).max(200) });

@ApiTags("users")
@ForKind("tenant")
@Controller("v1/users")
export class UsersController {
  constructor(
    private readonly users: UsersService,
    private readonly emails: ReportEmailsService,
  ) {}

  @Get()
  @Requires("users.read")
  list(@CurrentPrincipal() p: Principal, @Query() query: unknown) {
    assertTenant(p);
    return this.users.list(p, ListUsersQuery.parse(query));
  }

  @Patch(":id")
  @Requires("users.manage")
  update(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.users.update(p, Id.parse(id), UpdateUserRequest.parse(body), ctx);
  }

  /** The office switches a client contact's morning report email on or off (D-121). */
  @Put(":id/daily-report")
  @Requires("users.manage")
  setDailyReport(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.emails.set(p, Id.parse(id), DailyReportSwitch.parse(body).dailyReport, ctx);
  }

  @Get("invitations")
  @Requires("users.read")
  invitations(@CurrentPrincipal() p: Principal) {
    assertTenant(p);
    return this.users.listInvitations(p);
  }

  @Post("invitations")
  @Requires("users.invite")
  invite(@CurrentPrincipal() p: Principal, @Body() body: unknown, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    return this.users.invite(p, InviteRequest.parse(body), ctx);
  }

  @Post("invitations/:id/resend")
  @HttpCode(200)
  @Requires("users.invite")
  resend(@CurrentPrincipal() p: Principal, @Param("id") id: string, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    return this.users.resendInvitation(p, Id.parse(id), ctx);
  }

  @Delete("invitations/:id")
  @Requires("users.invite")
  async cancel(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    await this.users.revokeInvitation(p, Id.parse(id), ctx);
    return { ok: true };
  }
}

/** Public side of an invitation: see who invited you, then set your name and password. */
@ApiTags("users")
@Controller("v1/invitations")
export class PublicInvitationsController {
  constructor(
    private readonly invitations: InvitationsService,
    private readonly limiter: RateLimitService,
  ) {}

  @Public()
  @Post("preview")
  @HttpCode(200)
  async preview(@Body() body: unknown, @ReqCtx() ctx: RequestCtx) {
    await this.limiter.hit("invite", ctx.ip, 30);
    return this.invitations.preview(TokenBody.parse(body).token);
  }

  @Public()
  @Post("accept")
  @HttpCode(200)
  async accept(@Body() body: unknown, @ReqCtx() ctx: RequestCtx) {
    await this.limiter.hit("invite", ctx.ip, 30);
    const { token, fullName, password } = AcceptInviteRequest.parse(body);
    return this.invitations.accept(token, fullName, password, ctx);
  }
}

/**
 * Guard phone activation codes. Staff management (add/import guards) arrives in Phase 2; this endpoint
 * is the Phase 1 piece of "guard PIN auth + activation codes".
 */
@ApiTags("staff")
@ForKind("tenant")
@Controller("v1/staff")
export class StaffActivationController {
  constructor(private readonly guardAuth: GuardAuthService) {}

  @Post(":id/activation-code")
  @Requires("staff.activation")
  create(@CurrentPrincipal() p: Principal, @Param("id") id: string, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    return this.guardAuth.createActivationCode(p, Id.parse(id), ctx);
  }
}
