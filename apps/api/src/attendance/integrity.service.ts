import { createHash, randomBytes } from "node:crypto";
import { Inject, Injectable, Logger } from "@nestjs/common";
import { schema, type Tx } from "@guardops/db";
import { type IntegrityReport, type IntegrityResult } from "@guardops/shared";
import { eq } from "drizzle-orm";
import type { RequestCtx, TenantPrincipal } from "../auth/principal.js";
import { AuditService } from "../audit/audit.service.js";
import { AppProblem } from "../common/problem.filter.js";
import { ENV, type Env } from "../config/env.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import { IntegrityVerifier, judgeIntegrity } from "./integrity.js";

const NONCE_TTL_MS = 10 * 60_000;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

/**
 * Phone integrity checks (spec §9.3; D-040 lenient). The app asks for a nonce, gets a Play Integrity
 * token for it, and reports here — at activation and about once a day. Only a verified FAILED verdict
 * changes the phone to "failed" (its events are then refused); "could not check" is recorded only.
 */
@Injectable()
export class IntegrityService {
  private readonly logger = new Logger("Integrity");

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly tenantDb: TenantDb,
    private readonly verifier: IntegrityVerifier,
    private readonly audit: AuditService,
  ) {}

  private certs() {
    return this.env.GUARD_APP_CERT_SHA256.split(",")
      .map((c) => c.trim())
      .filter(Boolean);
  }

  private async device(tx: Tx, p: TenantPrincipal) {
    const [s] = await tx
      .select({
        deviceId: schema.sessions.deviceId,
        revokedAt: schema.sessions.revokedAt,
        expiresAt: schema.sessions.expiresAt,
      })
      .from(schema.sessions)
      .where(eq(schema.sessions.id, p.sessionId));
    if (!s || s.revokedAt || s.expiresAt < new Date()) throw new AppProblem("UNAUTHENTICATED");
    if (!s.deviceId) throw new AppProblem("FORBIDDEN", "Use the guard app on your own phone");
    return s.deviceId;
  }

  /** POST /v1/me/integrity/nonce — 32 random bytes, base64url (Google: URL-safe, 16–500 chars). */
  nonce(p: TenantPrincipal) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const deviceId = await this.device(tx, p);
      const nonce = randomBytes(32).toString("base64url");
      await tx
        .update(schema.devices)
        .set({
          integrityNonceHash: hash(nonce),
          integrityNonceExpiresAt: new Date(Date.now() + NONCE_TTL_MS),
        })
        .where(eq(schema.devices.id, deviceId));
      return { nonce, stub: this.verifier.stub };
    });
  }

  /** POST /v1/me/integrity */
  async report(
    p: TenantPrincipal,
    body: IntegrityReport,
    ctx: RequestCtx,
  ): Promise<IntegrityResult> {
    const now = new Date();
    // 1. Check and use up the nonce (one try per nonce).
    const deviceId = await this.tenantDb.run(p.tenantId, async (tx) => {
      const id = await this.device(tx, p);
      if (body.outcome === "token") {
        const [d] = await tx
          .select({
            h: schema.devices.integrityNonceHash,
            exp: schema.devices.integrityNonceExpiresAt,
          })
          .from(schema.devices)
          .where(eq(schema.devices.id, id));
        if (!d?.h || d.h !== hash(body.nonce) || !d.exp || d.exp < now)
          throw new AppProblem("VALIDATION_FAILED", "This check is too old. Try again.");
        await tx
          .update(schema.devices)
          .set({ integrityNonceHash: null, integrityNonceExpiresAt: null })
          .where(eq(schema.devices.id, id));
      }
      return id;
    });

    // 2. Ask Google (outside the transaction: it's a network call).
    const decoded =
      body.outcome === "token" && !this.verifier.stub
        ? await this.verifier.decode(body.token)
        : null;
    const judged =
      decoded && body.outcome === "token"
        ? judgeIntegrity(decoded, {
            nonce: body.nonce,
            packageName: this.env.GUARD_APP_PACKAGE,
            certs: this.certs(),
            now,
          })
        : null;

    // 3. Save. Without a verdict the status stays as it was (a failed phone can't "un-fail" itself
    //    by reporting "unavailable"), only the attempt is recorded.
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const detail = judged
        ? judged.detail
        : {
            couldNotCheck:
              body.outcome === "unavailable"
                ? body.error
                : this.verifier.stub
                  ? "STUB: INTEGRITY_PROVIDER=none"
                  : "decode failed",
          };
      const [before] = await tx
        .select({ status: schema.devices.attestationStatus })
        .from(schema.devices)
        .where(eq(schema.devices.id, deviceId));
      const status = judged?.status ?? before?.status ?? "unchecked";
      await tx
        .update(schema.devices)
        .set({
          attestationStatus: status,
          attestationDetail: { ...detail, at: now.toISOString() },
          ...(judged ? { attestationCheckedAt: now } : {}),
        })
        .where(eq(schema.devices.id, deviceId));
      if (judged && judged.status !== before?.status) {
        await this.audit.record(tx, {
          tenantId: p.tenantId,
          actor: { type: "user", id: p.userId },
          action:
            judged.status === "failed" ? "device.integrity_failed" : "device.integrity_passed",
          targetType: "device",
          targetId: deviceId,
          data: judged.detail,
          ctx,
        });
        if (judged.status === "failed")
          this.logger.warn(
            { tenantId: p.tenantId, deviceId, ...judged.detail },
            "integrity failed",
          );
      }
      return { status, checkedAt: now.toISOString(), stub: this.verifier.stub };
    });
  }
}
