import { Inject, Injectable } from "@nestjs/common";
import { companyBillingState, type Db, schema, type Tx } from "@guardops/db";
import {
  type LoginNextStep,
  mfaRequired,
  ROLE_PERMISSIONS,
  type SessionUser,
  TenantSettings,
} from "@guardops/shared";
import { and, eq } from "drizzle-orm";
import { toString as qrToSvg } from "qrcode";
import { AuditService } from "../audit/audit.service.js";
import { AppProblem } from "../common/problem.filter.js";
import { ENV, type Env } from "../config/env.js";
import { DB } from "../infra/infra.module.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import { AFTER_SUCCESS, afterFailure, isLocked } from "./credentials.js";
import { burnVerifyTime, verifySecret } from "./crypto/passwords.js";
import { DataCrypto } from "./crypto/secrets.js";
import { generateTotpSecret, otpauthUrl, verifyTotp } from "./crypto/totp.js";
import type { Principal, RequestCtx, TenantPrincipal } from "./principal.js";
import { type IssuedSession, SessionsService } from "./sessions.service.js";
import { type MfaPurpose, TokensService } from "./tokens.service.js";

export type LoginResult =
  | { next: "done"; session: IssuedSession; user: SessionUser }
  | { next: Exclude<LoginNextStep, "done">; mfaToken: string };

type UserRow = typeof schema.users.$inferSelect;

export function toSessionUser(u: UserRow): SessionUser {
  return {
    id: u.id,
    kind: "tenant",
    tenantId: u.tenantId,
    role: u.role,
    fullName: u.fullName,
    email: u.email,
    mfaEnabled: !!u.mfaEnabledAt,
    preferredLanguage: u.preferredLanguage,
  };
}

/**
 * Sign-in for agency staff on the web (spec §4, §16): email + password (Argon2id), then TOTP for roles
 * that require it. Wrong passwords and codes count towards the same 5-try / 15-minute lockout.
 */
@Injectable()
export class AuthService {
  private readonly crypto: DataCrypto;

  constructor(
    @Inject(ENV) private readonly env: Env,
    // auth_lookups is the one global table read before the tenant is known (DECISIONS D-012).
    @Inject(DB) private readonly db: Db,
    private readonly tenantDb: TenantDb,
    private readonly sessions: SessionsService,
    private readonly tokens: TokensService,
    private readonly audit: AuditService,
  ) {
    this.crypto = new DataCrypto(env.AUTH_DATA_KEY);
  }

  get dataCrypto(): DataCrypto {
    return this.crypto;
  }

  async findTenantByEmail(email: string): Promise<{ tenantId: string; userId: string } | null> {
    const [row] = await this.db
      .select({ tenantId: schema.authLookups.tenantId, userId: schema.authLookups.userId })
      .from(schema.authLookups)
      .where(
        and(
          eq(schema.authLookups.kind, "email"),
          eq(schema.authLookups.keyHash, this.crypto.lookupHash("email", email)),
        ),
      );
    return row ?? null;
  }

  private async loadUser(tx: Tx, userId: string) {
    const [row] = await tx
      .select({ u: schema.users, status: schema.tenants.status })
      .from(schema.users)
      .innerJoin(schema.tenants, eq(schema.tenants.id, schema.users.tenantId))
      .where(eq(schema.users.id, userId));
    return row ?? null;
  }

  private async recordFailure(
    tenantId: string,
    u: UserRow,
    action: string,
    ctx: RequestCtx,
  ): Promise<boolean> {
    const upd = afterFailure(u);
    await this.tenantDb.run(tenantId, async (tx) => {
      await tx.update(schema.users).set(upd).where(eq(schema.users.id, u.id));
      await this.audit.record(tx, {
        tenantId,
        actor: { type: "user", id: u.id, name: u.fullName },
        action,
        targetType: "user",
        targetId: u.id,
        data: { locked: !!upd.lockedUntil },
        ctx,
      });
    });
    return !!upd.lockedUntil;
  }

  async login(email: string, password: string, ctx: RequestCtx): Promise<LoginResult> {
    const lookup = await this.findTenantByEmail(email);
    if (!lookup) {
      await burnVerifyTime(password);
      throw new AppProblem("INVALID_CREDENTIALS");
    }
    const { tenantId } = lookup;
    const row = await this.tenantDb.run(tenantId, (tx) => this.loadUser(tx, lookup.userId));
    if (!row || row.u.deletedAt || !row.u.passwordHash || row.u.role === "GUARD") {
      await burnVerifyTime(password);
      throw new AppProblem("INVALID_CREDENTIALS");
    }
    const u = row.u;
    if (row.status === "archived") throw new AppProblem("TENANT_SUSPENDED");
    if (isLocked(u)) throw new AppProblem("ACCOUNT_LOCKED");

    const ok = await verifySecret(u.passwordHash!, password);
    if (!ok || u.status !== "active") {
      // A disabled account gets the same answer as a wrong password: don't reveal which accounts exist.
      const locked = ok ? false : await this.recordFailure(tenantId, u, "auth.login_failed", ctx);
      throw new AppProblem(locked ? "ACCOUNT_LOCKED" : "INVALID_CREDENTIALS");
    }

    const purpose: MfaPurpose | null = u.mfaEnabledAt
      ? "mfa_verify"
      : mfaRequired(u.role)
        ? "mfa_setup"
        : null;
    if (purpose) {
      await this.tenantDb.run(tenantId, (tx) =>
        tx.update(schema.users).set(AFTER_SUCCESS).where(eq(schema.users.id, u.id)),
      );
      return {
        next: purpose,
        mfaToken: this.tokens.signMfa({ kind: "tenant", userId: u.id, tenantId, purpose }),
      };
    }
    return this.finishLogin(tenantId, u, ctx, "auth.login");
  }

  private async finishLogin(
    tenantId: string,
    u: UserRow,
    ctx: RequestCtx,
    action: string,
    extra: Partial<typeof schema.users.$inferInsert> = {},
  ): Promise<LoginResult> {
    return this.tenantDb.run(tenantId, async (tx) => {
      const [updated] = await tx
        .update(schema.users)
        .set({ ...AFTER_SUCCESS, lastLoginAt: new Date(), ...extra })
        .where(eq(schema.users.id, u.id))
        .returning();
      const session = await this.sessions.create(tx, {
        tenantId,
        userId: u.id,
        role: u.role,
        kind: "web",
        ctx,
      });
      await this.audit.record(tx, {
        tenantId,
        actor: { type: "user", id: u.id, name: u.fullName },
        action,
        targetType: "user",
        targetId: u.id,
        data: { sessionId: session.sessionId },
        ctx,
      });
      return { next: "done" as const, session, user: toSessionUser(updated!) };
    });
  }

  private async ticket(mfaToken: string, purpose: MfaPurpose) {
    const t = this.tokens.verifyMfa(mfaToken, purpose, "tenant");
    if (!t?.tenantId) throw new AppProblem("UNAUTHENTICATED");
    const row = await this.tenantDb.run(t.tenantId, (tx) => this.loadUser(tx, t.userId));
    if (!row || row.u.status !== "active" || row.u.deletedAt || row.status === "archived") {
      throw new AppProblem("UNAUTHENTICATED");
    }
    if (isLocked(row.u)) throw new AppProblem("ACCOUNT_LOCKED");
    return { tenantId: t.tenantId, u: row.u };
  }

  /** Step 1 of MFA setup: make a secret and show it as a QR code. Only after a password check. */
  async mfaSetup(mfaToken: string): Promise<{ secret: string; otpauthUrl: string; qrSvg: string }> {
    const { tenantId, u } = await this.ticket(mfaToken, "mfa_setup");
    if (u.mfaEnabledAt) throw new AppProblem("CONFLICT");
    const secret = generateTotpSecret();
    await this.tenantDb.run(tenantId, (tx) =>
      tx
        .update(schema.users)
        .set({ mfaSecretEnc: this.crypto.encrypt(secret) })
        .where(eq(schema.users.id, u.id)),
    );
    const url = otpauthUrl(this.env.APP_NAME, u.email ?? u.fullName, secret);
    return { secret, otpauthUrl: url, qrSvg: await qrToSvg(url, { type: "svg", margin: 1 }) };
  }

  /** Step 2 of MFA setup: the first code proves the phone app works; MFA is then on for good. */
  async mfaConfirm(mfaToken: string, code: string, ctx: RequestCtx): Promise<LoginResult> {
    const { tenantId, u } = await this.ticket(mfaToken, "mfa_setup");
    if (u.mfaEnabledAt || !u.mfaSecretEnc) throw new AppProblem("CONFLICT");
    const step = verifyTotp(this.crypto.decrypt(u.mfaSecretEnc), code, Date.now(), null);
    if (step === null) {
      const locked = await this.recordFailure(tenantId, u, "auth.mfa_failed", ctx);
      throw new AppProblem(locked ? "ACCOUNT_LOCKED" : "MFA_CODE_WRONG");
    }
    return this.finishLogin(tenantId, u, ctx, "auth.mfa_enabled", {
      mfaEnabledAt: new Date(),
      mfaLastStep: step,
    });
  }

  async mfaVerify(mfaToken: string, code: string, ctx: RequestCtx): Promise<LoginResult> {
    const { tenantId, u } = await this.ticket(mfaToken, "mfa_verify");
    if (!u.mfaEnabledAt || !u.mfaSecretEnc) throw new AppProblem("UNAUTHENTICATED");
    const step = verifyTotp(
      this.crypto.decrypt(u.mfaSecretEnc),
      code,
      Date.now(),
      u.mfaLastStep ?? null,
    );
    if (step === null) {
      const locked = await this.recordFailure(tenantId, u, "auth.mfa_failed", ctx);
      throw new AppProblem(locked ? "ACCOUNT_LOCKED" : "MFA_CODE_WRONG");
    }
    return this.finishLogin(tenantId, u, ctx, "auth.login", { mfaLastStep: step });
  }

  async logout(p: Principal, ctx: RequestCtx): Promise<void> {
    if (p.kind !== "tenant" || !p.tenantId) return;
    const tenantId = p.tenantId;
    await this.tenantDb.run(tenantId, async (tx) => {
      await this.sessions.revoke(tx, tenantId, p.sessionId, "logout");
      await this.audit.record(tx, {
        tenantId,
        actor: { type: "user", id: p.userId },
        action: "auth.logout",
        targetType: "user",
        targetId: p.userId,
        ctx,
      });
    });
  }

  /** Everything the admin app needs after sign-in: who you are, your company, what you may do. */
  async me(p: TenantPrincipal) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const [u] = await tx.select().from(schema.users).where(eq(schema.users.id, p.userId));
      const [t] = await tx.select().from(schema.tenants).where(eq(schema.tenants.id, p.tenantId));
      if (!u || !t || u.status !== "active" || u.deletedAt) throw new AppProblem("UNAUTHENTICATED");
      // Phase 9: what the billing banners need, and the support-view banner (D-103).
      const billing = await companyBillingState(tx, p.tenantId, new Date());
      const [imp] = p.impersonationId
        ? await tx
            .select()
            .from(schema.impersonationSessions)
            .where(eq(schema.impersonationSessions.id, p.impersonationId))
        : [];
      return {
        user: toSessionUser(u),
        company: {
          id: t.id,
          name: t.name,
          status: t.status,
          country: t.country,
          timezone: t.timezone,
          currency: t.currency,
          locale: t.locale,
          branding: t.branding,
          onboardingStep: t.onboardingStep,
          onboardingCompleted: !!t.onboardingCompletedAt,
          settings: TenantSettings.parse(t.settings),
          suspendedFor: t.suspendedFor,
          billing,
        },
        permissions: ROLE_PERMISSIONS[u.role],
        impersonation: imp
          ? {
              sessionId: imp.id,
              byName: imp.platformUserName,
              reason: imp.reason,
              expiresAt: imp.expiresAt.toISOString(),
            }
          : null,
      };
    });
  }

  async listSessions(p: TenantPrincipal) {
    const rows = await this.tenantDb.run(p.tenantId, (tx) =>
      this.sessions.listForUser(tx, p.tenantId, p.userId),
    );
    return rows.map((r) => ({ ...r, current: r.id === p.sessionId }));
  }

  async revokeSession(p: TenantPrincipal, sessionId: string, ctx: RequestCtx): Promise<void> {
    await this.tenantDb.run(p.tenantId, async (tx) => {
      const [s] = await tx
        .select({ id: schema.sessions.id })
        .from(schema.sessions)
        .where(and(eq(schema.sessions.id, sessionId), eq(schema.sessions.userId, p.userId)));
      if (!s) throw new AppProblem("NOT_FOUND");
      await this.sessions.revoke(tx, p.tenantId, sessionId, "revoked_by_user");
      await this.audit.record(tx, {
        tenantId: p.tenantId,
        actor: { type: "user", id: p.userId },
        action: "auth.session_revoked",
        targetType: "user",
        targetId: p.userId,
        data: { sessionId },
        ctx,
      });
    });
  }
}
