import { Body, Controller, Get, Param, Put } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { CompanyProfile, ONBOARDING_STEPS } from "@guardops/shared";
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

  @Put("profile")
  @Requires("company.write")
  profile(@CurrentPrincipal() p: Principal, @Body() body: unknown, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    return this.company.updateProfile(p, CompanyProfile.parse(body), ctx);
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
