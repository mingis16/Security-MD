import { type CanActivate, type ExecutionContext, Inject, Injectable } from "@nestjs/common";
import { compareVersions, HEADER_APP_VERSION } from "@guardops/shared";
import type { FastifyRequest } from "fastify";
import { AppProblem } from "../common/problem.filter.js";
import { ENV, type Env } from "../config/env.js";

/** Routes only the guard phone app calls. */
const GUARD_APP_ROUTES = /^\/v1\/(me|auth\/guard)(\/|\?|$)/;

/**
 * Force update (spec §12.1): the guard app sends `x-app-version` on every call; anything older than
 * MIN_GUARD_APP_VERSION gets 426 APP_UPDATE_REQUIRED and the app shows its "Please update" screen.
 * No header counts as 0.0.0, so it only bites once a minimum is set.
 */
@Injectable()
export class AppVersionGuard implements CanActivate {
  constructor(@Inject(ENV) private readonly env: Env) {}

  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<FastifyRequest>();
    if (!GUARD_APP_ROUTES.test(req.url)) return true;
    const sent = req.headers[HEADER_APP_VERSION];
    const version = typeof sent === "string" ? sent : "0.0.0";
    if (compareVersions(version, this.env.MIN_GUARD_APP_VERSION) < 0) {
      throw new AppProblem(
        "APP_UPDATE_REQUIRED",
        `This app is version ${version.slice(0, 20)}; ${this.env.MIN_GUARD_APP_VERSION} or newer is needed`,
      );
    }
    return true;
  }
}
