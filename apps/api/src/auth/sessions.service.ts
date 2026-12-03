import { Injectable } from "@nestjs/common";
import { newId, schema, type Tx } from "@guardops/db";
import type { Role } from "@guardops/shared";
import { and, desc, eq, isNull, ne } from "drizzle-orm";
import { AppProblem } from "../common/problem.filter.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import { AuditService } from "../audit/audit.service.js";
import {
  makeCompoundToken,
  parseCompoundToken,
  safeEqual,
  sha256,
  randomToken,
} from "./crypto/secrets.js";
import type { Principal, RequestCtx } from "./principal.js";
import { TokensService } from "./tokens.service.js";

/** Idle lifetime: a web session ends after 7 days unused; a guard phone after 60 days unused. */
export const SESSION_TTL_S = { web: 7 * 24 * 3600, device: 60 * 24 * 3600 } as const;
/** Two tabs refreshing at once is normal, not theft: an old token used within this window is just refused. */
const ROTATION_GRACE_MS = 60_000;

export interface IssuedSession {
  sessionId: string;
  accessToken: string;
  refreshToken: string;
  refreshTtlS: number;
}

/**
 * Tenant refresh-token sessions (spec §4 Auth): stored hashed, rotated on every use. Presenting an old
 * (already rotated) token after the grace window means it was copied — the whole session is revoked.
 * Token format `<tenantId>.<sessionId>.<secret>` lets us find the row without a cross-tenant search.
 */
@Injectable()
export class SessionsService {
  constructor(
    private readonly tenantDb: TenantDb,
    private readonly tokens: TokensService,
    private readonly audit: AuditService,
  ) {}

  async create(
    tx: Tx,
    a: {
      tenantId: string;
      userId: string;
      role: Role;
      kind: "web" | "device";
      deviceId?: string;
      ctx: RequestCtx;
    },
  ): Promise<IssuedSession> {
    const sessionId = newId();
    const { token, secretHash } = makeCompoundToken(a.tenantId, sessionId);
    const ttl = SESSION_TTL_S[a.kind];
    await tx.insert(schema.sessions).values({
      id: sessionId,
      tenantId: a.tenantId,
      userId: a.userId,
      deviceId: a.deviceId ?? null,
      kind: a.kind,
      tokenHash: secretHash,
      userAgent: a.ctx.userAgent,
      ip: a.ctx.ip,
      expiresAt: new Date(Date.now() + ttl * 1000),
    });
    const principal: Principal = {
      kind: "tenant",
      userId: a.userId,
      tenantId: a.tenantId,
      role: a.role,
      sessionId,
    };
    return {
      sessionId,
      accessToken: this.tokens.signAccess(principal),
      refreshToken: token,
      refreshTtlS: ttl,
    };
  }

  async rotate(
    refreshToken: string,
    ctx: RequestCtx,
  ): Promise<IssuedSession & { principal: Principal }> {
    const parsed = parseCompoundToken(refreshToken);
    if (!parsed || parsed.scope === "p") throw new AppProblem("UNAUTHENTICATED");
    const tenantId = parsed.scope;

    const outcome = await this.tenantDb.run(tenantId, async (tx) => {
      const [row] = await tx
        .select({ s: schema.sessions, u: schema.users })
        .from(schema.sessions)
        .innerJoin(schema.users, eq(schema.users.id, schema.sessions.userId))
        .where(eq(schema.sessions.id, parsed.rowId));
      if (!row || row.s.revokedAt || row.s.expiresAt < new Date()) return { ok: false as const };
      const { s, u } = row;

      if (!safeEqual(s.tokenHash, parsed.secretHash)) {
        const isOld = safeEqual(s.previousTokenHash, parsed.secretHash);
        const inGrace = s.rotatedAt && Date.now() - s.rotatedAt.getTime() < ROTATION_GRACE_MS;
        if (isOld && !inGrace) {
          await this.revoke(tx, tenantId, s.id, "reuse_detected");
          await this.audit.record(tx, {
            tenantId,
            actor: { type: "system" },
            action: "auth.session_reuse_detected",
            targetType: "user",
            targetId: u.id,
            data: { sessionId: s.id },
            ctx,
          });
          return { ok: false as const, commit: true };
        }
        return { ok: false as const };
      }
      if (u.status !== "active" || u.deletedAt) {
        await this.revoke(tx, tenantId, s.id, "user_disabled");
        return { ok: false as const, commit: true };
      }

      const secret = randomToken(32);
      const ttl = SESSION_TTL_S[s.kind];
      await tx
        .update(schema.sessions)
        .set({
          tokenHash: sha256(secret),
          previousTokenHash: s.tokenHash,
          rotatedAt: new Date(),
          lastUsedAt: new Date(),
          expiresAt: new Date(Date.now() + ttl * 1000),
          ip: ctx.ip,
        })
        .where(eq(schema.sessions.id, s.id));
      const principal: Principal = {
        kind: "tenant",
        userId: u.id,
        tenantId,
        role: u.role,
        sessionId: s.id,
      };
      return {
        ok: true as const,
        issued: {
          principal,
          sessionId: s.id,
          accessToken: this.tokens.signAccess(principal),
          refreshToken: `${tenantId}.${s.id}.${secret}`,
          refreshTtlS: ttl,
        },
      };
    });
    if (!outcome.ok) throw new AppProblem("UNAUTHENTICATED");
    return outcome.issued;
  }

  async revoke(tx: Tx, tenantId: string, sessionId: string, reason: string): Promise<void> {
    await tx
      .update(schema.sessions)
      .set({ revokedAt: new Date(), revokedReason: reason })
      .where(
        and(
          eq(schema.sessions.tenantId, tenantId),
          eq(schema.sessions.id, sessionId),
          isNull(schema.sessions.revokedAt),
        ),
      );
  }

  async revokeAllForUser(
    tx: Tx,
    tenantId: string,
    userId: string,
    reason: string,
    exceptSessionId?: string,
  ) {
    const conds = [
      eq(schema.sessions.tenantId, tenantId),
      eq(schema.sessions.userId, userId),
      isNull(schema.sessions.revokedAt),
    ];
    if (exceptSessionId) conds.push(ne(schema.sessions.id, exceptSessionId));
    await tx
      .update(schema.sessions)
      .set({ revokedAt: new Date(), revokedReason: reason })
      .where(and(...conds));
  }

  async listForUser(tx: Tx, tenantId: string, userId: string) {
    return tx
      .select({
        id: schema.sessions.id,
        kind: schema.sessions.kind,
        userAgent: schema.sessions.userAgent,
        ip: schema.sessions.ip,
        createdAt: schema.sessions.createdAt,
        lastUsedAt: schema.sessions.lastUsedAt,
      })
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.tenantId, tenantId),
          eq(schema.sessions.userId, userId),
          isNull(schema.sessions.revokedAt),
        ),
      )
      .orderBy(desc(schema.sessions.lastUsedAt));
  }
}
