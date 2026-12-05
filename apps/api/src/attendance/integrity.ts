/**
 * Phone integrity (spec §9.3): Google Play Integrity "classic" requests with a one-time server nonce,
 * decoded by Google and judged here. Behind an interface so the default is a clearly-labelled STUB
 * (`INTEGRITY_PROVIDER=none`) until the founder creates the Google Cloud project (DECISIONS D-040).
 */
import { createSign } from "node:crypto";
import { Logger } from "@nestjs/common";
import type { Env } from "../config/env.js";

/** The parts of a decoded verdict we use (field names from Google's docs, 2026). */
export interface IntegrityPayload {
  requestDetails?: { requestPackageName?: string; nonce?: string; timestampMillis?: string };
  appIntegrity?: {
    appRecognitionVerdict?: string;
    packageName?: string;
    certificateSha256Digest?: string[];
    versionCode?: string;
  };
  deviceIntegrity?: { deviceRecognitionVerdict?: string[] };
  accountDetails?: { appLicensingVerdict?: string };
}

export interface IntegrityJudgement {
  status: "passed" | "failed";
  /** Plain labels for support/audit — never the raw token. */
  detail: {
    problems: string[];
    device: string[];
    app: string | null;
    licensing: string | null;
  };
}

const DEVICE_OK = new Set([
  "MEETS_DEVICE_INTEGRITY",
  "MEETS_BASIC_INTEGRITY",
  "MEETS_STRONG_INTEGRITY",
]);
const MAX_AGE_MS = 10 * 60_000;

/**
 * Judges a decoded verdict. Fails when: it isn't the answer to OUR nonce, for OUR app, recently; the
 * phone meets no integrity label (rooted, emulator, hooked); or the app was re-signed by someone else
 * (when signing certificates are configured). The Play licence is NOT required: pilot APKs are
 * installed from a link, so they are "UNLICENSED" by design.
 */
export function judgeIntegrity(
  v: IntegrityPayload,
  want: { nonce: string; packageName: string; certs: string[]; now: Date },
): IntegrityJudgement {
  const problems: string[] = [];
  const rd = v.requestDetails ?? {};
  if (rd.nonce !== want.nonce) problems.push("NONCE_MISMATCH");
  if (rd.requestPackageName !== want.packageName) problems.push("PACKAGE_MISMATCH");
  const ts = Number(rd.timestampMillis);
  if (!Number.isFinite(ts) || Math.abs(want.now.getTime() - ts) > MAX_AGE_MS)
    problems.push("STALE_VERDICT");
  const device = v.deviceIntegrity?.deviceRecognitionVerdict ?? [];
  if (!device.some((l) => DEVICE_OK.has(l))) problems.push("DEVICE_NOT_TRUSTED");
  const app = v.appIntegrity ?? {};
  if (app.packageName && app.packageName !== want.packageName)
    problems.push("APP_PACKAGE_MISMATCH");
  if (want.certs.length && app.appRecognitionVerdict !== "UNEVALUATED") {
    const digests = app.certificateSha256Digest ?? [];
    if (!digests.some((d) => want.certs.includes(d))) problems.push("APP_RESIGNED");
  }
  return {
    status: problems.length ? "failed" : "passed",
    detail: {
      problems,
      device,
      app: app.appRecognitionVerdict ?? null,
      licensing: v.accountDetails?.appLicensingVerdict ?? null,
    },
  };
}

export abstract class IntegrityVerifier {
  /** True for the STUB: verdicts are not checked or enforced. */
  abstract readonly stub: boolean;
  /** Asks Google to decode the token. null = could not decode right now (network, quota…). */
  abstract decode(token: string): Promise<IntegrityPayload | null>;
}

/** STUB (INTEGRITY_PROVIDER=none): nothing is sent anywhere; every check is "could not check". */
export class NoIntegrityVerifier extends IntegrityVerifier {
  readonly stub = true;
  private readonly logger = new Logger("Integrity");
  async decode(): Promise<IntegrityPayload | null> {
    this.logger.warn("STUB integrity check: INTEGRITY_PROVIDER=none, verdict not verified");
    return null;
  }
}

interface ServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

/** Google's decodeIntegrityToken, authorised with the project's service account (OAuth JWT flow). */
export class GoogleIntegrityVerifier extends IntegrityVerifier {
  readonly stub = false;
  private readonly logger = new Logger("Integrity");
  private readonly account: ServiceAccount;
  private token: { value: string; expiresAt: number } | null = null;

  constructor(
    private readonly env: Env,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    super();
    this.account = JSON.parse(
      Buffer.from(env.GOOGLE_SERVICE_ACCOUNT_JSON_B64 ?? "", "base64").toString("utf8"),
    ) as ServiceAccount;
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    const tokenUri = this.account.token_uri ?? "https://oauth2.googleapis.com/token";
    const now = Math.floor(Date.now() / 1000);
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({
      iss: this.account.client_email,
      scope: "https://www.googleapis.com/auth/playintegrity",
      aud: tokenUri,
      iat: now,
      exp: now + 3600,
    })}`;
    const sig = createSign("RSA-SHA256")
      .update(unsigned)
      .sign(this.account.private_key, "base64url");
    const res = await this.fetcher(tokenUri, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: `${unsigned}.${sig}`,
      }),
    });
    if (!res.ok) throw new Error(`Google token request failed (${res.status})`);
    const body = (await res.json()) as { access_token: string; expires_in: number };
    this.token = { value: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
    return body.access_token;
  }

  async decode(integrityToken: string): Promise<IntegrityPayload | null> {
    try {
      const url = `https://playintegrity.googleapis.com/v1/${encodeURIComponent(this.env.GUARD_APP_PACKAGE)}:decodeIntegrityToken`;
      const res = await this.fetcher(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${await this.accessToken()}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ integrity_token: integrityToken }),
      });
      // Any refusal (incl. 400 "bad token") counts as "could not check", never as "failed": a wrong
      // server setting must not block every honest guard. A real failure needs a decoded verdict.
      if (!res.ok) {
        this.logger.warn({ status: res.status }, "integrity decode failed; will retry later");
        return null;
      }
      const body = (await res.json()) as { tokenPayloadExternal?: IntegrityPayload };
      return body.tokenPayloadExternal ?? {};
    } catch (err) {
      this.logger.warn({ err }, "integrity decode error; will retry later");
      return null;
    }
  }
}
