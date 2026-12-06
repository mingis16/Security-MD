import { Body, Controller, Delete, Get, Param, Put, Req } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { CompanyProfile, ONBOARDING_STEPS } from "@guardops/shared";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { AppProblem } from "../common/problem.filter.js";
import {
  assertTenant,
  CurrentPrincipal,
  ForKind,
  type Principal,
  ReqCtx,
  type RequestCtx,
  Requires,
} from "../auth/principal.js";
import { CompanyService } from "./company.service.js";

const Step = z.enum(ONBOARDING_STEPS);

/** "Company" in the UI (= tenant in code, spec §5.1 glossary). */
@ApiTags("company")
@ForKind("tenant")
@Controller("v1/company")
export class CompanyController {
  constructor(private readonly company: CompanyService) {}

  @Get()
  @Requires("company.read")
  get(@CurrentPrincipal() p: Principal) {
    assertTenant(p);
    return this.company.get(p);
  }

  @Get("setup")
  @Requires("company.read")
  setup(@CurrentPrincipal() p: Principal) {
    assertTenant(p);
    return this.company.setup(p);
  }

  @Put("profile")
  @Requires("company.write")
  profile(@CurrentPrincipal() p: Principal, @Body() body: unknown, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    return this.company.updateProfile(p, CompanyProfile.parse(body), ctx);
  }

  @Get("logo")
  @Requires("company.read")
  logo(@CurrentPrincipal() p: Principal) {
    assertTenant(p);
    return this.company.logoUrl(p);
  }

  /** Upload the picture as the request body (image/png, image/jpeg or image/webp). */
  @Put("logo")
  @Requires("company.write")
  setLogo(@CurrentPrincipal() p: Principal, @Req() req: FastifyRequest, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    if (!Buffer.isBuffer(req.body))
      throw new AppProblem("VALIDATION_FAILED", "Choose a picture to upload");
    return this.company.setLogo(p, String(req.headers["content-type"] ?? ""), req.body, ctx);
  }

  @Delete("logo")
  @Requires("company.write")
  async removeLogo(@CurrentPrincipal() p: Principal, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    await this.company.removeLogo(p, ctx);
    return { ok: true };
  }

  /** Full settings document (Settings → Shift rules / Patrols / Pay rules). */
  @Put("settings")
  @Requires("company.write")
  settings(@CurrentPrincipal() p: Principal, @Body() body: unknown, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    return this.company.updateSettings(p, body, ctx);
  }

  /** Onboarding wizard: PUT /v1/company/onboarding/{company|workType|strictness|rules|pay|done}. */
  @Put("onboarding/:step")
  @Requires("company.write")
  wizard(
    @CurrentPrincipal() p: Principal,
    @Param("step") step: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.company.saveWizardStep(p, Step.parse(step), body ?? {}, ctx);
  }
}
