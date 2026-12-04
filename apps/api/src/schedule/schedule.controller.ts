import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { LocalDate, RosterTemplateInput, ShiftInput, startOfWeek } from "@guardops/shared";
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
import { ScheduleService } from "./schedule.service.js";

const WeekQuery = z.object({ siteId: z.uuid(), start: LocalDate.transform(startOfWeek) });
const GuardsQuery = WeekQuery.extend({ q: z.string().trim().max(100).optional() });
const AssignBody = z.object({ guardId: z.uuid(), confirm: z.boolean().default(false) });
const MoveBody = z.object({ shiftId: z.uuid(), confirm: z.boolean().default(false) });
const SecondShiftBody = z.object({
  durationMinutes: z.number().int().min(60).max(960).optional(),
  confirm: z.boolean().default(false),
});
const ShiftPatch = z.object({
  requiredGuards: z.number().int().min(1).max(20).optional(),
  isOpen: z.boolean().optional(),
  notes: z.string().trim().max(500).nullable().optional(),
});
const GenerateBody = z.object({ weeks: z.number().int().min(1).max(8).default(4) });
const MyShiftsQuery = z.object({
  from: z.coerce.date().default(() => new Date(Date.now() - 86_400_000)),
  to: z.coerce.date().default(() => new Date(Date.now() + 14 * 86_400_000)),
});

@ApiTags("schedule")
@ForKind("tenant")
@Controller("v1/roster-templates")
export class RosterTemplatesController {
  constructor(private readonly schedule: ScheduleService) {}

  @Get()
  @Requires("schedule.read")
  list(@CurrentPrincipal() p: Principal, @Query("siteId") siteId?: string) {
    assertTenant(p);
    return this.schedule.listTemplates(p, siteId ? Id.parse(siteId) : undefined);
  }

  @Post()
  @Requires("schedule.write")
  create(@CurrentPrincipal() p: Principal, @Body() body: unknown, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    return this.schedule.createTemplate(p, RosterTemplateInput.parse(body), ctx);
  }

  @Put(":id")
  @Requires("schedule.write")
  update(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.schedule.updateTemplate(p, Id.parse(id), RosterTemplateInput.parse(body), ctx);
  }

  @Delete(":id")
  @Requires("schedule.write")
  remove(@CurrentPrincipal() p: Principal, @Param("id") id: string, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    return this.schedule.removeTemplate(p, Id.parse(id), ctx);
  }

  @Post(":id/generate")
  @HttpCode(200)
  @Requires("schedule.write")
  generate(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.schedule.regenerate(p, Id.parse(id), GenerateBody.parse(body ?? {}).weeks, ctx);
  }
}

@ApiTags("schedule")
@ForKind("tenant")
@Controller("v1/schedule")
export class ScheduleController {
  constructor(private readonly schedule: ScheduleService) {}

  /** The week grid for one site (weeks start on Monday). */
  @Get("week")
  @Requires("schedule.read")
  week(@CurrentPrincipal() p: Principal, @Query() query: unknown) {
    assertTenant(p);
    const q = WeekQuery.parse(query);
    return this.schedule.week(p, q.siteId, q.start);
  }

  @Get("guards")
  @Requires("schedule.read")
  guards(@CurrentPrincipal() p: Principal, @Query() query: unknown) {
    assertTenant(p);
    const q = GuardsQuery.parse(query);
    return this.schedule.guards(p, q.siteId, q.q, q.start);
  }
}

@ApiTags("schedule")
@ForKind("tenant")
@Controller("v1/shifts")
export class ShiftsController {
  constructor(private readonly schedule: ScheduleService) {}

  @Post()
  @Requires("schedule.write")
  create(@CurrentPrincipal() p: Principal, @Body() body: unknown, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    return this.schedule.createShift(p, ShiftInput.parse(body), ctx);
  }

  @Put(":id")
  @Requires("schedule.write")
  update(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    return this.schedule.updateShift(p, Id.parse(id), ShiftPatch.parse(body), ctx);
  }

  @Delete(":id")
  @Requires("schedule.write")
  async cancel(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    await this.schedule.cancelShift(p, Id.parse(id), ctx);
    return { ok: true };
  }

  /**
   * Put a guard on a shift. Returns `needs_confirmation` with plain-words warnings (too little rest,
   * too many hours, second shift) unless `confirm: true`. Overlaps are always refused (409).
   */
  @Post(":id/assignments")
  @HttpCode(200)
  @Requires("schedule.write")
  assign(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    const b = AssignBody.parse(body);
    return this.schedule.assign(p, Id.parse(id), b.guardId, b.confirm, ctx);
  }
}

@ApiTags("schedule")
@ForKind("tenant")
@Controller("v1/assignments")
export class AssignmentsController {
  constructor(private readonly schedule: ScheduleService) {}

  @Delete(":id")
  @Requires("schedule.write")
  async remove(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    await this.schedule.unassign(p, Id.parse(id), ctx);
    return { ok: true };
  }

  @Post(":id/move")
  @HttpCode(200)
  @Requires("schedule.write")
  move(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    const b = MoveBody.parse(body);
    return this.schedule.move(p, Id.parse(id), b.shiftId, b.confirm, ctx);
  }

  @Post(":id/second-shift")
  @HttpCode(200)
  @Requires("schedule.write")
  secondShift(
    @CurrentPrincipal() p: Principal,
    @Param("id") id: string,
    @Body() body: unknown,
    @ReqCtx() ctx: RequestCtx,
  ) {
    assertTenant(p);
    const b = SecondShiftBody.parse(body ?? {});
    return this.schedule.secondShift(p, Id.parse(id), b.durationMinutes, b.confirm, ctx);
  }

  /** Supervisors (attendance.review) and schedulers may approve a second shift. */
  @Post(":id/approve")
  @HttpCode(200)
  @Requires("schedule.read")
  approve(@CurrentPrincipal() p: Principal, @Param("id") id: string, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    return this.schedule.approve(p, Id.parse(id), ctx);
  }
}

/** The signed-in guard's own shifts and open shifts (the guard app uses these from Phase 3). */
@ApiTags("me")
@ForKind("tenant")
@Controller("v1/me")
export class MyShiftsController {
  constructor(private readonly schedule: ScheduleService) {}

  @Get("shifts")
  @Requires("self.shifts")
  shifts(@CurrentPrincipal() p: Principal, @Query() query: unknown) {
    assertTenant(p);
    const q = MyShiftsQuery.parse(query);
    return this.schedule.myShifts(p, q.from, q.to);
  }

  @Get("open-shifts")
  @Requires("self.shifts")
  openShifts(@CurrentPrincipal() p: Principal) {
    assertTenant(p);
    return this.schedule.openShiftsForGuard(p);
  }

  @Post("open-shifts/:id/claim")
  @HttpCode(200)
  @Requires("self.shifts")
  claim(@CurrentPrincipal() p: Principal, @Param("id") id: string, @ReqCtx() ctx: RequestCtx) {
    assertTenant(p);
    return this.schedule.claimOpenShift(p, Id.parse(id), ctx);
  }
}
