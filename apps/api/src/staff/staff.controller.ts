import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
} from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { importTemplateCsv, QuickAddInput, SalaryChangeInput, StaffInput } from "@guardops/shared";
import type { FastifyReply, FastifyRequest } from "fastify";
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
import { AppProblem } from "../common/problem.filter.js";
import { sendFile } from "../pay/pay.controller.js";
import { Id } from "../common/validation.js";
import { ImportsService } from "./imports.service.js";
import { EraseInput, PrivacyService } from "./privacy.service.js";
import { ListStaffQuery, StaffService } from "./staff.service.js";

const StatusBody = z.object({ status: z.enum(["active", "disabled"]) });
const ScopesBody = z.object({ siteIds: z.array(z.uuid()).max(500) });

/** Staff (guards). Static routes are declared before ":id" ones. */
@ApiTags("staff")
@ForKind("tenant")
@Controller("v1/staff")
export class StaffController {
  constructor(
    private readonly staff: StaffService,
    private readonly imports: ImportsService,
    private readonly privacy: PrivacyService,
  ) {}

  @Get()
  @Requires("staff.read")
  list(@CurrentPrincipal() p: Principal, @Query() query: unknown) {
    assertTenant(p);
    return this.staff.list(p, ListStaffQuery.parse(query));
  }

  @Post()
  @Requires("staff.write")
  create(@CurrentPrincipal() p: Principal, @Body() body: unknown, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    return this.staff.create(p, StaffInput.parse(body), ctx);
  }

  /** Quick-add drawer: guard + salary + shift pattern in one go. */
  @Post("quick-add")
  @Requires("staff.write")
  quickAdd(@CurrentPrincipal() p: Principal, @Body() body: unknown, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    return this.staff.quickAdd(p, QuickAddInput.parse(body), ctx);
  }

  // ── bulk import ───────────────────────────────────────────────────────────────────────────

  @Get("imports/template.csv")
  @Requires("staff.write")
  @Header("content-type", "text/csv; charset=utf-8")
  @Header("content-disposition", 'attachment; filename="staff-import-template.csv"')
  template() {
    return importTemplateCsv();
  }

  @Get("imports")
  @Requires("staff.write")
  listImports(@CurrentPrincipal() p: Principal) {
    assertTenant(p);
    return this.imports.list(p);
  }

  /** Upload the file as the request body (CSV or XLSX); the name goes in the x-file-name header. */
  @Post("imports")
  @Requires("staff.write")
  upload(@CurrentPrincipal() p: Principal, @Req() req: FastifyRequest, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    const body = req.body;
    if (!Buffer.isBuffer(body)) {
      throw new AppProblem("VALIDATION_FAILED", "Choose a .xlsx or .csv file to upload");
    }
    const rawName = req.headers["x-file-name"];
    const fileName = (typeof rawName === "string" ? decodeURIComponent(rawName) : "staff.csv")
      .replace(/[^\w .()-]/g, "_")
      .slice(0, 200);
    return this.imports.upload(p, fileName, String(req.headers["content-type"] ?? ""), body, ctx);
  }

  @Get("imports/:id")
  @Requires("staff.write")
  getImport(@CurrentPrincipal() p: Principal, @Param("id") id: string) {
    assertTenant(p);
    return this.imports.get(p, Id.parse(id));
  }

  @Get("imports/:id/errors.csv")
  @Requires("staff.write")
  @Header("content-type", "text/csv; charset=utf-8")
  @Header("content-disposition", 'attachment; filename="import-problems.csv"')
  importErrors(@CurrentPrincipal() p: Principal, @Param("id") id: string) {
    assertTenant(p);
    return this.imports.errorsCsv(p, Id.parse(id));
  }

  @Post("imports/:id/run")
  @HttpCode(200)
  @Requires("staff.write")
  runImport(@CurrentPrincipal() p: Principal, @Param("id") id: string, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    return this.imports.run(p, Id.parse(id), ctx);
  }

  @Delete("imports/:id")
  @Requires("staff.write")
  async cancelImport(@CurrentPrincipal() p: Principal, @Param("id") id: string) {
    assertTenant(p);
    await this.imports.cancel(p, Id.parse(id));
    return { ok: true };
  }

  // ── one guard ─────────────────────────────────────────────────────────────────────────────

  @Get(":id")
  @Requires("staff.read")
  get(@CurrentPrincipal() p: Principal, @Param("id") id: string) {
    assertTenant(p);
    return this.staff.get(p, Id.parse(id));
  }

  @Put(":id")
  @Requires("staff.write")
  update(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.staff.update(p, Id.parse(id), StaffInput.parse(body), ctx);
  }

  @Post(":id/status")
  @HttpCode(200)
  @Requires("staff.write")
  status(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.staff.setStatus(p, Id.parse(id), StatusBody.parse(body).status, ctx);
  }

  @Delete(":id")
  @Requires("staff.write")
  remove(@CurrentPrincipal() p: Principal, @Param("id") id: string, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    return this.staff.remove(p, Id.parse(id), ctx);
  }

  @Post(":id/restore")
  @HttpCode(200)
  @Requires("staff.write")
  async restore(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    await this.staff.restore(p, Id.parse(id), ctx);
    return { ok: true };
  }

  @Post(":id/device-reset")
  @HttpCode(200)
  @Requires("staff.activation")
  resetDevice(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.staff.resetDevice(p, Id.parse(id), ctx);
  }

  /** Everything kept about one guard, as one JSON file (SPEC §16, D-119). Owner / admin only. */
  @Get(":id/personal-data")
  @Requires("privacy.manage")
  async personalData(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @ReqCtx() ctx: RequestCtx,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    assertTenant(p);
    const data = await this.privacy.exportData(p, Id.parse(id), ctx);
    const badge = String(data.person.badgeNumber ?? "").replace(/[^A-Za-z0-9_-]/g, "") || "guard";
    return sendFile(reply, {
      contentType: "application/json; charset=utf-8",
      filename: `personal-data-${badge}.json`,
      body: Buffer.from(JSON.stringify(data, null, 2)),
    });
  }

  /** Erase a switched-off guard's personal data; legal records stay (D-119). Owner / admin only. */
  @Post(":id/erase")
  @HttpCode(200)
  @Requires("privacy.manage")
  erase(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.privacy.erase(p, Id.parse(id), EraseInput.parse(body), ctx);
  }

  /** Pay section — only OWNER, ADMIN and PAYROLL (spec §6). */
  @Get(":id/pay")
  @Requires("pay.read")
  pay(@CurrentPrincipal() p: Principal, @Param("id") id: string) {
    assertTenant(p);
    return this.staff.pay(p, Id.parse(id));
  }

  @Post(":id/pay")
  @Requires("pay.write")
  setSalary(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.staff.setSalary(p, Id.parse(id), SalaryChangeInput.parse(body), ctx);
  }
}

/** Which sites a supervisor or client viewer may see (Users & roles). */
@ApiTags("users")
@ForKind("tenant")
@Controller("v1/users")
export class UserScopesController {
  constructor(private readonly staff: StaffService) {}

  @Get(":id/sites")
  @Requires("users.read")
  get(@CurrentPrincipal() p: Principal, @Param("id") id: string) {
    assertTenant(p);
    return this.staff.getScopes(p, Id.parse(id)).then((siteIds) => ({ siteIds }));
  }

  @Put(":id/sites")
  @Requires("users.manage")
  set(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.staff.setScopes(p, Id.parse(id), ScopesBody.parse(body).siteIds, ctx);
  }
}
