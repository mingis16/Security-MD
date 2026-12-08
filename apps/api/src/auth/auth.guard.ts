import { type CanActivate, type ExecutionContext, Injectable } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { can, COOKIE_CSRF, HEADER_CSRF, type Permission } from "@guardops/shared";
import type { FastifyRequest } from "fastify";
import { timingSafeEqual } from "node:crypto";
import { AppProblem } from "../common/problem.filter.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import { cookieNames } from "./cookies.js";
import { PlatformDb } from "../platform/platform-db.service.js";
import {
  ALLOW_WHEN_IMPERSONATING,
  ALLOW_WHEN_SUSPENDED,
  IS_PUBLIC,
  type Principal,
  PRINCIPAL_KIND,
  REQUIRES,
  requestCtx,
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
 * 4. Company status: suspended ⇒ read-only for staff; guards blocked by a manual pause but not by a
 *    pause for non-payment (D-101); archived ⇒ blocked (spec §7).
 * 5. Support view (D-103): read-only, must still be open, every request in the platform audit log.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: TokensService,
    private readonly tenantDb: TenantDb,
    private readonly platformDb: PlatformDb,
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
      const { status, suspendedFor } = await this.tenantDb.access(principal.tenantId);
      if (status === null || status === "archived") throw new AppProblem("UNAUTHENTICATED");
      // Support view first, so every request in it (refused ones too) is in the platform audit log.
      if (principal.impersonationId) await this.supportView(req, ctx, principal);
      if (status === "suspended") {
        const guardMayWork = principal.role === "GUARD" && suspendedFor === "nonpayment";
        if (principal.role === "GUARD" && !guardMayWork) throw new AppProblem("TENANT_SUSPENDED");
        if (
          !guardMayWork &&
          !SAFE_METHODS.has(req.method) &&
          !this.meta<boolean>(ALLOW_WHEN_SUSPENDED, ctx)
        ) {
          throw new AppProblem("TENANT_SUSPENDED");
        }
      }
    }
    return true;
  }

  private async supportView(req: FastifyRequest, ctx: ExecutionContext, p: Principal) {
    const tenantId = p.tenantId!;
    const open = await this.tenantDb.impersonationOpen(tenantId, p.impersonationId!);
    if (!open) throw new AppProblem("UNAUTHENTICATED", "The support view has ended");
    const refused =
      !SAFE_METHODS.has(req.method) && !this.meta<boolean>(ALLOW_WHEN_IMPERSONATING, ctx);
    await this.platformDb.run(
      {
        actor: { type: "platform", id: open.platformUserId, name: open.platformUserName },
        action: "platform.impersonation_request",
        targetTenantId: tenantId,
        targetType: "impersonation",
        targetId: p.impersonationId!,
        data: {
          method: req.method,
          path: req.url.split("?")[0]?.slice(0, 200),
          ...(refused && { refused: true }),
        },
        ctx: requestCtx(req),
      },
      async () => undefined,
    );
    if (refused) throw new AppProblem("SUPPORT_READ_ONLY");
  }
}
