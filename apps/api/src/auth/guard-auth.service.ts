import { Inject, Injectable } from "@nestjs/common";
import { type Db, newId, schema } from "@guardops/db";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import type { GuardActivateRequest } from "@guardops/shared";
import { AuditService } from "../audit/audit.service.js";
import { AppProblem } from "../common/problem.filter.js";
import { DB } from "../infra/infra.module.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import { AFTER_SUCCESS, afterFailure, isLocked } from "./credentials.js";
import { hashSecret, verifySecret } from "./crypto/passwords.js";
import { DataCrypto, randomDigits } from "./crypto/secrets.js";
import type { RequestCtx, TenantPrincipal } from "./principal.js";
import { type IssuedSession, SessionsService } from "./sessions.service.js";
import { ENV, type Env } from "../config/env.js";
import { parseDeviceKey } from "../attendance/verify.js";
import { fieldError } from "../common/validation.js";

export const ACTIVATION_TTL_HOURS = 72;

export interface GuardSession extends IssuedSession {
  tenantId: string;
  deviceId: string;
  user: { id: string; fullName: string; preferredLanguage: string };
}

/**
 * Guard sign-in (spec §12.1, §9.3):
 * - An admin creates a one-time 8-digit activation code (valid 72 h), shared by WhatsApp/SMS.
 * - The guard types it on the phone with a new PIN: the phone is bound as the guard's ONE active device
 *   (any older phone is revoked) and a long-lived device session starts.
 * - After that: PIN on the bound device. 5 wrong PINs lock the account for 15 minutes.
 * - Phase 3: the phone sends its hardware public key (spec §9.3), checked here to be a valid P-256 key,
 *   and the guard's photo consent (spec §9.4). Integrity verdicts are STUB until Phase 4 (D-034).
 */
@Injectable()
export class GuardAuthService {
  private readonly crypto: DataCrypto;

  constructor(
    @Inject(ENV) env: Env,
    @Inject(DB) private readonly db: Db,
    private readonly tenantDb: TenantDb,
    private readonly sessions: SessionsService,
    private readonly audit: AuditService,
  ) {
    this.crypto = new DataCrypto(env.AUTH_DATA_KEY);
  }

  /** Admin action: a fresh code for a guard (older unused codes for that guard stop working). */
  async createActivationCode(
    p: TenantPrincipal,
    guardId: string,
    ctx: RequestCtx,
  ): Promise<{ code: string; expiresAt: string }> {
    const guard = await this.tenantDb.run(p.tenantId, async (tx) => {
      const [u] = await tx.select().from(schema.users).where(eq(schema.users.id, guardId));
      return u ?? null;
    });
    if (!guard || guard.role !== "GUARD" || guard.deletedAt) throw new AppProblem("NOT_FOUND");
    if (guard.status !== "active") throw new AppProblem("CONFLICT", "This guard is switched off");

    const expiresAt = new Date(Date.now() + ACTIVATION_TTL_HOURS * 3600_000);
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = randomDigits(8);
      try {
        await this.tenantDb.run(p.tenantId, async (tx) => {
          await tx
            .delete(schema.authLookups)
            .where(
              and(
                eq(schema.authLookups.kind, "activation"),
                eq(schema.authLookups.tenantId, p.tenantId),
                eq(schema.authLookups.userId, guardId),
              ),
            );
          await tx.insert(schema.authLookups).values({
            kind: "activation",
            keyHash: this.crypto.lookupHash("activation", code),
            tenantId: p.tenantId,
            userId: guardId,
            expiresAt,
          });
          await this.audit.record(tx, {
            tenantId: p.tenantId,
            actor: { type: "user", id: p.userId },
            action: "guard.activation_code_created",
            targetType: "user",
            targetId: guardId,
            data: { expiresAt: expiresAt.toISOString() },
            ctx,
          });
        });
        return { code, expiresAt: expiresAt.toISOString() };
      } catch (err) {
        // 1 in 100 million chance the code is already in use by someone else: try another.
        if ((err as { code?: string }).code !== "23505") throw err;
      }
    }
    throw new AppProblem("INTERNAL");
  }

  async activate(
    input: z.infer<typeof GuardActivateRequest>,
    ctx: RequestCtx,
  ): Promise<GuardSession> {
    const keyHash = this.crypto.lookupHash("activation", input.code);
    const [lookup] = await this.db
      .select()
      .from(schema.authLookups)
      .where(
        and(eq(schema.authLookups.kind, "activation"), eq(schema.authLookups.keyHash, keyHash)),
      );
    if (!lookup || !lookup.expiresAt || lookup.expiresAt < new Date())
      throw new AppProblem("CODE_INVALID");
    if (input.device.publicKey && !parseDeviceKey(input.device.publicKey)) {
      throw fieldError(["device", "publicKey"], "The phone's security key is not valid");
    }
    const tenantId = lookup.tenantId;
    const pinHash = await hashSecret(input.pin);

    return this.tenantDb.run(tenantId, async (tx) => {
      const [row] = await tx
        .select({
          u: schema.users,
          status: schema.tenants.status,
          suspendedFor: schema.tenants.suspendedFor,
        })
        .from(schema.users)
        .innerJoin(schema.tenants, eq(schema.tenants.id, schema.users.tenantId))
        .where(eq(schema.users.id, lookup.userId));
      if (!row || row.u.role !== "GUARD" || row.u.status !== "active" || row.u.deletedAt) {
        throw new AppProblem("CODE_INVALID");
      }
      // A pause for non-payment keeps guards working (D-101); a manual pause does not.
      if (
        (row.status === "suspended" && row.suspendedFor !== "nonpayment") ||
        row.status === "archived"
      )
        throw new AppProblem("TENANT_SUSPENDED");
      const u = row.u;

      // New phone ⇒ the old one is revoked, with its sessions (spec §9.3).
      const old = await tx
        .update(schema.devices)
        .set({ revokedAt: new Date() })
        .where(and(eq(schema.devices.userId, u.id), isNull(schema.devices.revokedAt)))
        .returning({ id: schema.devices.id });
      await this.sessions.revokeAllForUser(tx, tenantId, u.id, "device_replaced");

      const deviceId = newId();
      await tx.insert(schema.devices).values({
        id: deviceId,
        tenantId,
        userId: u.id,
        platform: input.device.platform,
        model: input.device.model ?? null,
        osVersion: input.device.osVersion ?? null,
        appVersion: input.device.appVersion ?? null,
        publicKey: input.device.publicKey ?? null,
        lastSeenAt: new Date(),
      });
      await tx
        .update(schema.users)
        .set({
          pinHash,
          ...AFTER_SUCCESS,
          lastLoginAt: new Date(),
          ...(input.photoConsentVersion && {
            photoConsentAt: new Date(),
            photoConsentVersion: input.photoConsentVersion,
          }),
        })
        .where(eq(schema.users.id, u.id));
      await tx
        .delete(schema.authLookups)
        .where(
          and(eq(schema.authLookups.kind, "activation"), eq(schema.authLookups.keyHash, keyHash)),
        );
      const session = await this.sessions.create(tx, {
        tenantId,
        userId: u.id,
        role: "GUARD",
        kind: "device",
        deviceId,
        ctx,
      });
      await this.audit.record(tx, {
        tenantId,
        actor: { type: "user", id: u.id, name: u.fullName },
        action: "guard.device_activated",
        targetType: "user",
        targetId: u.id,
        data: {
          deviceId,
          platform: input.device.platform,
          model: input.device.model,
          keyBound: !!input.device.publicKey,
          photoConsentVersion: input.photoConsentVersion ?? null,
          replaced: old.map((d) => d.id),
        },
        ctx,
      });
      return {
        ...session,
        tenantId,
        deviceId,
        user: { id: u.id, fullName: u.fullName, preferredLanguage: u.preferredLanguage },
      };
    });
  }

  async pinLogin(
    tenantId: string,
    deviceId: string,
    pin: string,
    ctx: RequestCtx,
  ): Promise<GuardSession> {
    const found = await this.tenantDb.run(tenantId, async (tx) => {
      const [row] = await tx
        .select({
          d: schema.devices,
          u: schema.users,
          status: schema.tenants.status,
          suspendedFor: schema.tenants.suspendedFor,
        })
        .from(schema.devices)
        .innerJoin(schema.users, eq(schema.users.id, schema.devices.userId))
        .innerJoin(schema.tenants, eq(schema.tenants.id, schema.devices.tenantId))
        .where(eq(schema.devices.id, deviceId));
      return row ?? null;
    });
    // Unknown/revoked device: the phone must be activated again with a new code.
    if (
      !found ||
      found.d.revokedAt ||
      found.u.role !== "GUARD" ||
      found.u.deletedAt ||
      !found.u.pinHash
    ) {
      throw new AppProblem("UNAUTHENTICATED");
    }
    const { u } = found;
    if (
      (found.status === "suspended" && found.suspendedFor !== "nonpayment") ||
      found.status === "archived"
    )
      throw new AppProblem("TENANT_SUSPENDED");
    if (isLocked(u)) throw new AppProblem("ACCOUNT_LOCKED");

    const ok = await verifySecret(u.pinHash!, pin);
    if (!ok || u.status !== "active") {
      if (!ok) {
        const upd = afterFailure(u);
        await this.tenantDb.run(tenantId, async (tx) => {
          await tx.update(schema.users).set(upd).where(eq(schema.users.id, u.id));
          await this.audit.record(tx, {
            tenantId,
            actor: { type: "user", id: u.id, name: u.fullName },
            action: "guard.pin_failed",
            targetType: "user",
            targetId: u.id,
            data: { deviceId, locked: !!upd.lockedUntil },
            ctx,
          });
        });
        if (upd.lockedUntil) throw new AppProblem("ACCOUNT_LOCKED");
      }
      throw new AppProblem("INVALID_CREDENTIALS");
    }

    return this.tenantDb.run(tenantId, async (tx) => {
      await tx
        .update(schema.users)
        .set({ ...AFTER_SUCCESS, lastLoginAt: new Date() })
        .where(eq(schema.users.id, u.id));
      await tx
        .update(schema.devices)
        .set({ lastSeenAt: new Date() })
        .where(eq(schema.devices.id, deviceId));
      const session = await this.sessions.create(tx, {
        tenantId,
        userId: u.id,
        role: "GUARD",
        kind: "device",
        deviceId,
        ctx,
      });
      await this.audit.record(tx, {
        tenantId,
        actor: { type: "user", id: u.id, name: u.fullName },
        action: "guard.login",
        targetType: "user",
        targetId: u.id,
        data: { deviceId },
        ctx,
      });
      return {
        ...session,
        tenantId,
        deviceId,
        user: { id: u.id, fullName: u.fullName, preferredLanguage: u.preferredLanguage },
      };
    });
  }
}
