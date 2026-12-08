import { createParamDecorator, type ExecutionContext, SetMetadata } from "@nestjs/common";
import type { Permission, Role } from "@guardops/shared";
import type { FastifyRequest } from "fastify";

/** The signed-in caller, taken from a verified access token. */
export interface Principal {
  kind: "tenant" | "platform";
  userId: string;
  /** null for platform staff. */
  tenantId: string | null;
  role: Role;
  sessionId: string;
  /**
   * Set while platform support views the company (Phase 9, D-103): the impersonation session id.
   * Such a principal is read-only and every request is written to the platform audit log.
   */
  impersonationId?: string;
}

export interface TenantPrincipal extends Principal {
  kind: "tenant";
  tenantId: string;
}

/** Who did something + where from — written to the audit log. */
export interface RequestCtx {
  requestId: string;
  ip: string | null;
  userAgent: string | null;
}

declare module "fastify" {
  interface FastifyRequest {
    principal?: Principal;
    tenantId?: string;
  }
}

export const IS_PUBLIC = "auth:public";
export const REQUIRES = "auth:requires";
export const PRINCIPAL_KIND = "auth:kind";
export const ALLOW_WHEN_SUSPENDED = "auth:allowSuspended";
export const ALLOW_WHEN_IMPERSONATING = "auth:allowImpersonating";

/** No sign-in needed (login, accept invite, health…). */
export const Public = () => SetMetadata(IS_PUBLIC, true);
/** Every listed permission is required (spec §6 matrix, enforced in the API). */
export const Requires = (...permissions: Permission[]) => SetMetadata(REQUIRES, permissions);
/** Only tenant staff, or only platform staff, may call this. */
export const ForKind = (kind: Principal["kind"]) => SetMetadata(PRINCIPAL_KIND, kind);
/** Write endpoints that still work for a suspended company (e.g. sign out). */
export const AllowWhenSuspended = () => SetMetadata(ALLOW_WHEN_SUSPENDED, true);
/** The few write endpoints a read-only support view may call (end the view, sign out). */
export const AllowWhenImpersonating = () => SetMetadata(ALLOW_WHEN_IMPERSONATING, true);

export const CurrentPrincipal = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): Principal => {
    const req = ctx.switchToHttp().getRequest<FastifyRequest>();
    if (!req.principal) throw new Error("CurrentPrincipal used on a public route");
    return req.principal;
  },
);

export function requestCtx(req: FastifyRequest): RequestCtx {
  const ua = req.headers["user-agent"];
  return {
    requestId: String(req.id),
    ip: req.ip ?? null,
    userAgent: typeof ua === "string" ? ua.slice(0, 300) : null,
  };
}

export const ReqCtx = createParamDecorator((_: unknown, ctx: ExecutionContext): RequestCtx =>
  requestCtx(ctx.switchToHttp().getRequest<FastifyRequest>()),
);

export function assertTenant(p: Principal): asserts p is TenantPrincipal {
  if (p.kind !== "tenant" || !p.tenantId) throw new Error("Expected a tenant principal");
}
