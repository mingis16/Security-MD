import { type CanActivate, type ExecutionContext, Injectable } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { can, COOKIE_CSRF, HEADER_CSRF, type Permission } from "@guardops/shared";
import type { FastifyRequest } from "fastify";
import { timingSafeEqual } from "node:crypto";
import { AppProblem } from "../common/problem.filter.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import { cookieNames } from "./cookies.js";
import {
  ALLOW_WHEN_SUSPENDED,
  IS_PUBLIC,
  type Principal,
  PRINCIPAL_KIND,
  REQUIRES,
} from "./principal.js";
import { TokensService } from "./tokens.service.js";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function sameString(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Global guard: every route needs a valid access token unless marked @Public().
 * 1. Token from `Authorization: Bearer` (guard app) or the httpOnly access cookie (admin web).
 * 2. Cookie-authenticated writes must carry the CSRF header matching the CSRF cookie.
 * 3. @Requires(...) permissions come from the shared matrix (spec §6).
 * 4. Company status: suspended ⇒ read-only for staff and blocked for guards; archived ⇒ blocked (spec §7).
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: TokensService,
    private readonly tenantDb: TenantDb,
  ) {}

  private meta<T>(key: string, ctx: ExecutionContext): T | undefined {
    return this.reflector.getAllAndOverride<T>(key, [ctx.getHandler(), ctx.getClass()]);
  }

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (this.meta<boolean>(IS_PUBLIC, ctx)) return true;
    const req = ctx.switchToHttp().getRequest<FastifyRequest>();

    const realm = req.url.startsWith("/v1/platform") ? "platform" : "tenant";
    const header = req.headers.authorization;
    let token: string | undefined;
    let fromCookie = false;
    if (typeof header === "string" && header.startsWith("Bearer ")) {
      token = header.slice(7).trim();
    } else {
      token = req.cookies?.[cookieNames(realm).access];
      fromCookie = true;
    }
    if (!token) throw new AppProblem("UNAUTHENTICATED");

    const principal = this.tokens.verifyAccess(token);
    if (!principal) throw new AppProblem("UNAUTHENTICATED");

    if (fromCookie && !SAFE_METHODS.has(req.method)) {
      const sent = req.headers[HEADER_CSRF];
      const cookie = req.cookies?.[COOKIE_CSRF];
      if (typeof sent !== "string" || !cookie || !sameString(sent, cookie))
        throw new AppProblem("CSRF_FAILED");
    }

    req.principal = principal;
    if (principal.tenantId) req.tenantId = principal.tenantId;

    const kind = this.meta<Principal["kind"]>(PRINCIPAL_KIND, ctx);
    if (kind && principal.kind !== kind) throw new AppProblem("FORBIDDEN");

    const required = this.meta<Permission[]>(REQUIRES, ctx) ?? [];
    if (!required.every((p) => can(principal.role, p))) throw new AppProblem("FORBIDDEN");

    if (principal.kind === "tenant" && principal.tenantId) {
      const status = await this.tenantDb.status(principal.tenantId);
      if (status === null || status === "archived") throw new AppProblem("UNAUTHENTICATED");
      if (status === "suspended") {
        if (principal.role === "GUARD") throw new AppProblem("TENANT_SUSPENDED");
        if (!SAFE_METHODS.has(req.method) && !this.meta<boolean>(ALLOW_WHEN_SUSPENDED, ctx)) {
          throw new AppProblem("TENANT_SUSPENDED");
        }
      }
    }
    return true;
  }
}
