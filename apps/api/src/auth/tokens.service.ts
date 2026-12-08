import { Inject, Injectable } from "@nestjs/common";
import { ROLES, type Role } from "@guardops/shared";
import { ENV, type Env } from "../config/env.js";
import { JwtSigner } from "./crypto/jwt.js";
import type { Principal } from "./principal.js";

export const ACCESS_TTL_S = 15 * 60;
export const MFA_TTL_S = 5 * 60;

export type MfaPurpose = "mfa_setup" | "mfa_verify";

export interface MfaTicket {
  kind: Principal["kind"];
  userId: string;
  tenantId: string | null;
  purpose: MfaPurpose;
}

/** Issues and checks the short-lived JWTs: 15-min access tokens and 5-min "password OK, now MFA" tickets. */
@Injectable()
export class TokensService {
  private readonly jwt: JwtSigner;

  constructor(@Inject(ENV) env: Env) {
    this.jwt = new JwtSigner(env.AUTH_JWT_SECRET);
  }

  /** `ttlS` is only shorter/longer for a support view, which lasts as long as its session (≤ 60 min). */
  signAccess(p: Principal, ttlS: number = ACCESS_TTL_S): string {
    return this.jwt.sign(
      {
        typ: "access",
        sub: p.userId,
        tid: p.tenantId,
        rol: p.role,
        sid: p.sessionId,
        knd: p.kind,
        ...(p.impersonationId ? { imp: p.impersonationId } : {}),
      },
      ttlS,
    );
  }

  verifyAccess(token: string): Principal | null {
    const c = this.jwt.verify(token);
    if (!c || c.typ !== "access") return null;
    const { sub, tid, rol, sid, knd, imp } = c;
    if (typeof sub !== "string" || typeof sid !== "string") return null;
    if (knd !== "tenant" && knd !== "platform") return null;
    if (!(ROLES as readonly unknown[]).includes(rol)) return null;
    if (knd === "tenant" && typeof tid !== "string") return null;
    return {
      kind: knd,
      userId: sub,
      tenantId: knd === "tenant" ? (tid as string) : null,
      role: rol as Role,
      sessionId: sid,
      ...(knd === "tenant" && typeof imp === "string" ? { impersonationId: imp } : {}),
    };
  }

  signMfa(t: MfaTicket): string {
    return this.jwt.sign(
      { typ: t.purpose, sub: t.userId, tid: t.tenantId, knd: t.kind },
      MFA_TTL_S,
    );
  }

  verifyMfa(token: string, purpose: MfaPurpose, kind: Principal["kind"]): MfaTicket | null {
    const c = this.jwt.verify(token);
    if (!c || c.typ !== purpose || c.knd !== kind || typeof c.sub !== "string") return null;
    if (kind === "tenant" && typeof c.tid !== "string") return null;
    return { kind, userId: c.sub, tenantId: kind === "tenant" ? (c.tid as string) : null, purpose };
  }
}
