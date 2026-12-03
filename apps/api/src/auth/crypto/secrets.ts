/**
 * Small, audited crypto helpers:
 * - AES-256-GCM encryption for MFA secrets at rest (a DB leak alone doesn't give away TOTP seeds).
 * - Keyed hashes (HMAC) for the global sign-in lookup table (no readable emails/codes stored).
 * - Random tokens and SHA-256 for refresh/invite tokens (high-entropy, so a plain hash is enough).
 * Keys are derived from AUTH_DATA_KEY with HKDF, one sub-key per purpose.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from "node:crypto";

const b64url = (buf: Buffer) => buf.toString("base64url");

export class DataCrypto {
  private readonly encKey: Buffer;
  private readonly lookupKey: Buffer;

  constructor(dataKey: string) {
    if (dataKey.length < 32) throw new Error("AUTH_DATA_KEY must be at least 32 characters");
    const ikm = Buffer.from(dataKey, "utf8");
    this.encKey = Buffer.from(hkdfSync("sha256", ikm, "guardops", "mfa-secret-encryption", 32));
    this.lookupKey = Buffer.from(hkdfSync("sha256", ikm, "guardops", "auth-lookup-hash", 32));
  }

  encrypt(plain: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.encKey, iv);
    const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return `v1.${b64url(iv)}.${b64url(ct)}.${b64url(cipher.getAuthTag())}`;
  }

  decrypt(sealed: string): string {
    const [v, iv, ct, tag] = sealed.split(".");
    if (v !== "v1" || !iv || !ct || !tag) throw new Error("Unknown ciphertext format");
    const decipher = createDecipheriv("aes-256-gcm", this.encKey, Buffer.from(iv, "base64url"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([
      decipher.update(Buffer.from(ct, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  }

  /** Keyed hash for auth_lookups. `kind` separates the email and activation-code namespaces. */
  lookupHash(kind: "email" | "activation", value: string): Buffer {
    return createHmac("sha256", this.lookupKey).update(`${kind}:${value}`).digest();
  }
}

export function randomToken(bytes = 32): string {
  return b64url(randomBytes(bytes));
}

export function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

export function safeEqual(a: Buffer | null | undefined, b: Buffer | null | undefined): boolean {
  return !!a && !!b && a.length === b.length && timingSafeEqual(a, b);
}

/** 8 random digits, e.g. "40719283" — easy to read out by phone and type on a keypad. */
export function randomDigits(n = 8): string {
  let s = "";
  for (let i = 0; i < n; i++) s += String(randomInt(0, 10));
  return s;
}

/**
 * Compound tokens carry the ids needed to find their row without a cross-tenant search:
 * `<tenantId>.<rowId>.<secret>` (refresh tokens, invitations). Only sha256(secret) is stored.
 */
export function makeCompoundToken(
  scope: string,
  rowId: string,
): { token: string; secretHash: Buffer } {
  const secret = randomToken(32);
  return { token: `${scope}.${rowId}.${secret}`, secretHash: sha256(secret) };
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const COMPOUND_RE = new RegExp(`^(${UUID}|p)\\.(${UUID})\\.([A-Za-z0-9_-]{40,64})$`);

export function parseCompoundToken(
  token: string,
): { scope: string; rowId: string; secretHash: Buffer } | null {
  const m = COMPOUND_RE.exec(token);
  if (!m) return null;
  return { scope: m[1]!, rowId: m[2]!, secretHash: sha256(m[3]!) };
}
