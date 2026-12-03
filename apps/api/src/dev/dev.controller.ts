import { Body, Controller, Get, Inject, NotFoundException, Post } from "@nestjs/common";
import { ApiExcludeController } from "@nestjs/swagger";
import { z } from "zod";
import { ENV, type Env } from "../config/env.js";
import { AppProblem } from "../common/problem.filter.js";
import { Public } from "../auth/principal.js";

const EchoBody = z.object({ name: z.string().min(2), phone: z.string().min(6) });

/**
 * Development-only endpoints that demonstrate the error format. Disabled (404) in production.
 */
@ApiExcludeController()
@Public()
@Controller("v1/dev")
export class DevController {
  constructor(@Inject(ENV) private readonly env: Env) {}

  private guard() {
    if (this.env.NODE_ENV === "production") throw new NotFoundException();
  }

  @Post("echo")
  echo(@Body() body: unknown) {
    this.guard();
    return EchoBody.parse(body);
  }

  @Get("boom")
  boom() {
    this.guard();
    throw new Error("secret internal detail that must never reach the client");
  }

  @Get("suspended")
  suspended() {
    this.guard();
    throw new AppProblem("TENANT_SUSPENDED");
  }
}
