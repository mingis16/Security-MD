/**
 * Minimal HS256 JWT (RFC 7519) for 15-minute access tokens (spec §4 Auth).
 *
 * Why not a library: the API compiles to CommonJS and the popular JWT library is ESM-only; HS256 with a
 * fixed algorithm is ~40 lines and easy to audit. The verifier only ever accepts `alg: HS256` (no
 * "none", no algorithm switching), checks exp/nbf with 30 s leeway, and the issuer/audience.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

const HEADER = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
const ISSUER = "guardops";
const AUDIENCE = "guardops-api";
const LEEWAY_S = 30;

export type JwtClaims = Record<string, unknown> & { exp: number; iat: number };

export class JwtSigner {
  private readonly key: Buffer;

  constructor(secret: string) {
    if (secret.length < 32) throw new Error("AUTH_JWT_SECRET must be at least 32 characters");
    this.key = Buffer.from(secret, "utf8");
  }

  private mac(data: string): Buffer {
    return createHmac("sha256", this.key).update(data).digest();
  }

  sign(claims: Record<string, unknown>, ttlSeconds: number, nowMs = Date.now()): string {
    const iat = Math.floor(nowMs / 1000);
    const payload = { ...claims, iss: ISSUER, aud: AUDIENCE, iat, exp: iat + ttlSeconds };
    const body = `${HEADER}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
    return `${body}.${this.mac(body).toString("base64url")}`;
  }

  /** Returns the claims, or null for any problem (bad format, signature, issuer, audience, expired). */
  verify(token: string, nowMs = Date.now()): JwtClaims | null {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [h, p, s] = parts as [string, string, string];
    if (h !== HEADER) return null; // exactly our header: alg HS256, nothing else
    const expected = this.mac(`${h}.${p}`);
    const given = Buffer.from(s, "base64url");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    let claims: JwtClaims;
    try {
      claims = JSON.parse(Buffer.from(p, "base64url").toString("utf8")) as JwtClaims;
    } catch {
      return null;
    }
    const now = Math.floor(nowMs / 1000);
    if (claims.iss !== ISSUER || claims.aud !== AUDIENCE) return null;
    if (typeof claims.exp !== "number" || now > claims.exp + LEEWAY_S) return null;
    if (typeof claims.nbf === "number" && now + LEEWAY_S < claims.nbf) return null;
    return claims;
  }
}
