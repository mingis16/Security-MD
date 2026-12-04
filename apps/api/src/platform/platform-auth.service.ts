import { Inject, Injectable } from "@nestjs/common";
import { newId, schema, type Tx } from "@guardops/db";
import { PLATFORM_PERMISSIONS, ROLE_PERMISSIONS, type SessionUser } from "@guardops/shared";
import { and, eq, isNull } from "drizzle-orm";
import { toString as qrToSvg } from "qrcode";
import { AFTER_SUCCESS, afterFailure, isLocked } from "../auth/credentials.js";
import { burnVerifyTime, verifySecret } from "../auth/crypto/passwords.js";
import {
  DataCrypto,
  makeCompoundToken,
  parseCompoundToken,
  randomToken,
  safeEqual,
  sha256,
} from "../auth/crypto/secrets.js";
import { generateTotpSecret, otpauthUrl, verifyTotp } from "../auth/crypto/totp.js";
import type { Principal, RequestCtx } from "../auth/principal.js";
import { SESSION_TTL_S } from "../auth/sessions.service.js";
import { type MfaPurpose, TokensService } from "../auth/tokens.service.js";
import { AppProblem } from "../common/problem.filter.js";
import { ENV, type Env } from "../config/env.js";
import { PlatformDb } from "./platform-db.service.js";

type PlatformUserRow = typeof schema.platformUsers.$inferSelect;

export interface PlatformSession {
  accessToken: string;
  refreshToken: string;
  refreshTtlS: number;
}

export type PlatformLoginResult =
  | { next: "done"; session: PlatformSession; user: SessionUser }
  | { next: "mfa_setup" | "mfa_verify"; mfaToken: string };

function toUser(u: PlatformUserRow): SessionUser {
  return {
    id: u.id,
    kind: "platform",
    tenantId: null,
    role: u.role,
    fullName: u.fullName,
    email: u.email,
    mfaEnabled: !!u.mfaEnabledAt,
    preferredLanguage: "en",
  };
}

const actorOf = (u: { id: string; fullName: string }) => ({
  type: "platform" as const,
  id: u.id,
  name: u.fullName,
});

/**
 * Sign-in for platform staff (the SaaS owner's team). Same rules as agency staff — Argon2id, lockout,
 * rotating refresh tokens — and MFA is ALWAYS required (spec §16). Every step is in platform_audit_logs.
 */
@Injectable()
export class PlatformAuthService {
  private readonly crypto: DataCrypto;

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly db: PlatformDb,
    private readonly tokens: TokensService,
  ) {
    this.crypto = new DataCrypto(env.AUTH_DATA_KEY);
  }

  private async byEmail(email: string) {
    return this.db.runUnaudited(async (tx) => {
      const [u] = await tx
        .select()
        .from(schema.platformUsers)
        .where(eq(schema.platformUsers.email, email));
      return u ?? null;
    });
  }

  private async byId(tx: Tx, id: string) {
    const [u] = await tx.select().from(schema.platformUsers).where(eq(schema.platformUsers.id, id));
    return u ?? null;
  }

  private async fail(u: PlatformUserRow, action: string, ctx: RequestCtx): Promise<never> {
    const upd = afterFailure(u);
    await this.db.run(
      { actor: actorOf(u), action, data: { locked: !!upd.lockedUntil }, ctx },
      (tx) => tx.update(schema.platformUsers).set(upd).where(eq(schema.platformUsers.id, u.id)),
    );
    throw new AppProblem(
      upd.lockedUntil
        ? "ACCOUNT_LOCKED"
        : action.includes("mfa")
          ? "MFA_CODE_WRONG"
          : "INVALID_CREDENTIALS",
    );
  }

  async login(email: string, password: string, ctx: RequestCtx): Promise<PlatformLoginResult> {
    const u = await this.byEmail(email);
    if (!u) {
      await burnVerifyTime(password);
      throw new AppProblem("INVALID_CREDENTIALS");
    }
    if (isLocked(u)) throw new AppProblem("ACCOUNT_LOCKED");
    const ok = await verifySecret(u.passwordHash, password);
    if (!ok) return this.fail(u, "platform.login_failed", ctx);
    if (u.status !== "active") throw new AppProblem("INVALID_CREDENTIALS");
    const purpose: MfaPurpose = u.mfaEnabledAt ? "mfa_verify" : "mfa_setup";
    await this.db.runUnaudited((tx) =>
      tx.update(schema.platformUsers).set(AFTER_SUCCESS).where(eq(schema.platformUsers.id, u.id)),
    );
    return {
      next: purpose,
      mfaToken: this.tokens.signMfa({ kind: "platform", userId: u.id, tenantId: null, purpose }),
    };
  }

  private async ticketUser(mfaToken: string, purpose: MfaPurpose) {
    const t = this.tokens.verifyMfa(mfaToken, purpose, "platform");
    if (!t) throw new AppProblem("UNAUTHENTICATED");
    const u = await this.db.runUnaudited((tx) => this.byId(tx, t.userId));
    if (!u || u.status !== "active") throw new AppProblem("UNAUTHENTICATED");
    if (isLocked(u)) throw new AppProblem("ACCOUNT_LOCKED");
    return u;
  }

  async mfaSetup(mfaToken: string) {
    const u = await this.ticketUser(mfaToken, "mfa_setup");
    if (u.mfaEnabledAt) throw new AppProblem("CONFLICT");
    const secret = generateTotpSecret();
    await this.db.runUnaudited((tx) =>
      tx
        .update(schema.platformUsers)
        .set({ mfaSecretEnc: this.crypto.encrypt(secret) })
        .where(eq(schema.platformUsers.id, u.id)),
    );
    const url = otpauthUrl(`${this.env.APP_NAME} Platform`, u.email, secret);
    return { secret, otpauthUrl: url, qrSvg: await qrToSvg(url, { type: "svg", margin: 1 }) };
  }

  async mfaConfirm(mfaToken: string, code: string, ctx: RequestCtx): Promise<PlatformLoginResult> {
    const u = await this.ticketUser(mfaToken, "mfa_setup");
    if (u.mfaEnabledAt || !u.mfaSecretEnc) throw new AppProblem("CONFLICT");
    const step = verifyTotp(this.crypto.decrypt(u.mfaSecretEnc), code, Date.now(), null);
    if (step === null) return this.fail(u, "platform.mfa_failed", ctx);
    return this.finish(u, ctx, "platform.mfa_enabled", {
      mfaEnabledAt: new Date(),
      mfaLastStep: step,
    });
  }

  async mfaVerify(mfaToken: string, code: string, ctx: RequestCtx): Promise<PlatformLoginResult> {
    const u = await this.ticketUser(mfaToken, "mfa_verify");
    if (!u.mfaEnabledAt || !u.mfaSecretEnc) throw new AppProblem("UNAUTHENTICATED");
    const step = verifyTotp(
      this.crypto.decrypt(u.mfaSecretEnc),
      code,
      Date.now(),
      u.mfaLastStep ?? null,
    );
    if (step === null) return this.fail(u, "platform.mfa_failed", ctx);
    return this.finish(u, ctx, "platform.login", { mfaLastStep: step });
  }

  private async finish(
    u: PlatformUserRow,
    ctx: RequestCtx,
    action: string,
    extra: Partial<typeof schema.platformUsers.$inferInsert>,
  ): Promise<PlatformLoginResult> {
    const sessionId = newId();
    const { token, secretHash } = makeCompoundToken("p", sessionId);
    const ttl = SESSION_TTL_S.web;
    const updated = await this.db.run(
      { actor: actorOf(u), action, data: { sessionId }, ctx },
      async (tx) => {
        const [row] = await tx
          .update(schema.platformUsers)
          .set({ ...AFTER_SUCCESS, lastLoginAt: new Date(), ...extra })
          .where(eq(schema.platformUsers.id, u.id))
          .returning();
        await tx.insert(schema.platformSessions).values({
          id: sessionId,
          userId: u.id,
          tokenHash: secretHash,
          userAgent: ctx.userAgent,
          ip: ctx.ip,
          expiresAt: new Date(Date.now() + ttl * 1000),
        });
        return row!;
      },
    );
    const principal: Principal = {
      kind: "platform",
      userId: u.id,
      tenantId: null,
      role: u.role,
      sessionId,
    };
    return {
      next: "done",
      session: {
        accessToken: this.tokens.signAccess(principal),
        refreshToken: token,
        refreshTtlS: ttl,
      },
      user: toUser(updated),
    };
  }

  async refresh(refreshToken: string, ctx: RequestCtx): Promise<PlatformSession> {
    const parsed = parseCompoundToken(refreshToken);
    if (!parsed || parsed.scope !== "p") throw new AppProblem("UNAUTHENTICATED");
    const result = await this.db.runUnaudited(async (tx) => {
      const [row] = await tx
        .select({ s: schema.platformSessions, u: schema.platformUsers })
        .from(schema.platformSessions)
        .innerJoin(
          schema.platformUsers,
          eq(schema.platformUsers.id, schema.platformSessions.userId),
        )
        .where(eq(schema.platformSessions.id, parsed.rowId));
      if (!row || row.s.revokedAt || row.s.expiresAt < new Date() || row.u.status !== "active")
        return null;
      const { s, u } = row;
      if (!safeEqual(s.tokenHash, parsed.secretHash)) {
        const isOld = safeEqual(s.previousTokenHash, parsed.secretHash);
        if (isOld && !(s.rotatedAt && Date.now() - s.rotatedAt.getTime() < 60_000)) {
          await tx
            .update(schema.platformSessions)
            .set({ revokedAt: new Date(), revokedReason: "reuse_detected" })
            .where(eq(schema.platformSessions.id, s.id));
          await this.db.audit(tx, {
            actor: actorOf(u),
            action: "platform.session_reuse_detected",
            data: { sessionId: s.id },
            ctx,
          });
        }
        return null;
      }
      const secret = randomToken(32);
      await tx
        .update(schema.platformSessions)
        .set({
          tokenHash: sha256(secret),
          previousTokenHash: s.tokenHash,
          rotatedAt: new Date(),
          lastUsedAt: new Date(),
          expiresAt: new Date(Date.now() + SESSION_TTL_S.web * 1000),
          ip: ctx.ip,
        })
        .where(eq(schema.platformSessions.id, s.id));
      const principal: Principal = {
        kind: "platform",
        userId: u.id,
        tenantId: null,
        role: u.role,
        sessionId: s.id,
      };
      return {
        accessToken: this.tokens.signAccess(principal),
        refreshToken: `p.${s.id}.${secret}`,
        refreshTtlS: SESSION_TTL_S.web,
      };
    });
    if (!result) throw new AppProblem("UNAUTHENTICATED");
    return result;
  }

  async logout(p: Principal, ctx: RequestCtx): Promise<void> {
    await this.db.run(
      { actor: { type: "platform", id: p.userId, name: null }, action: "platform.logout", ctx },
      (tx) =>
        tx
          .update(schema.platformSessions)
          .set({ revokedAt: new Date(), revokedReason: "logout" })
          .where(
            and(
              eq(schema.platformSessions.id, p.sessionId),
              isNull(schema.platformSessions.revokedAt),
            ),
          ),
    );
  }

  async me(p: Principal) {
    const u = await this.db.runUnaudited((tx) => this.byId(tx, p.userId));
    if (!u || u.status !== "active") throw new AppProblem("UNAUTHENTICATED");
    return {
      user: toUser(u),
      permissions: ROLE_PERMISSIONS[u.role].filter((x) =>
        (PLATFORM_PERMISSIONS as readonly string[]).includes(x),
      ),
    };
  }
}
