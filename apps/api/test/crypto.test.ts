import { describe, expect, it } from "vitest";
import { JwtSigner } from "../src/auth/crypto/jwt.js";
import { burnVerifyTime, hashSecret, verifySecret } from "../src/auth/crypto/passwords.js";
import {
  DataCrypto,
  makeCompoundToken,
  parseCompoundToken,
  randomDigits,
  safeEqual,
  sha256,
} from "../src/auth/crypto/secrets.js";
import {
  base32Decode,
  base32Encode,
  hotp,
  otpauthUrl,
  totpStep,
  verifyTotp,
} from "../src/auth/crypto/totp.js";
import { afterFailure, isLocked, MAX_FAILED_ATTEMPTS } from "../src/auth/credentials.js";

describe("Argon2id password/PIN hashing", () => {
  it("hashes in PHC format and verifies", async () => {
    const h = await hashSecret("guard the gate 24/7");
    expect(h).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await verifySecret(h, "guard the gate 24/7")).toBe(true);
    expect(await verifySecret(h, "guard the gate 24/8")).toBe(false);
  });

  it("salts every hash", async () => {
    expect(await hashSecret("1234")).not.toBe(await hashSecret("1234"));
  });

  it("rejects malformed stored hashes instead of throwing", async () => {
    expect(await verifySecret("not-a-hash", "x")).toBe(false);
    expect(await verifySecret("$argon2i$v=19$m=1,t=1,p=1$aaaa$bbbb", "x")).toBe(false);
  });

  it("burnVerifyTime runs without an account", async () => {
    await expect(burnVerifyTime("whatever")).resolves.toBeUndefined();
  });
});

describe("TOTP (RFC 6238 test vectors, SHA-1)", () => {
  // RFC 6238 Appendix B: secret "12345678901234567890", 8 digits.
  const secret = Buffer.from("12345678901234567890");
  it.each([
    [59, "94287082"],
    [1111111109, "07081804"],
    [1111111111, "14050471"],
    [1234567890, "89005924"],
    [2000000000, "69279037"],
  ])("t=%i → %s", (t, expected) => {
    expect(hotp(secret, Math.floor(t / 30), 8)).toBe(expected);
  });

  it("base32 round-trips", () => {
    const buf = Buffer.from("hello authenticator");
    expect(base32Decode(base32Encode(buf))).toEqual(buf);
    expect(base32Encode(Buffer.from("12345678901234567890"))).toBe(
      "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
    );
  });

  it("accepts the current code and ±1 step, refuses replays", () => {
    const b32 = base32Encode(secret);
    const now = 1_700_000_000_000;
    const step = totpStep(now);
    const code = hotp(secret, step);
    expect(verifyTotp(b32, code, now, null)).toBe(step);
    expect(verifyTotp(b32, hotp(secret, step - 1), now, null)).toBe(step - 1);
    expect(verifyTotp(b32, hotp(secret, step + 1), now, null)).toBe(step + 1);
    expect(verifyTotp(b32, hotp(secret, step - 2), now, null)).toBeNull();
    // Same code again after it was used: refused.
    expect(verifyTotp(b32, code, now, step)).toBeNull();
    expect(verifyTotp(b32, "abc123", now, null)).toBeNull();
  });

  it("builds an otpauth link for authenticator apps", () => {
    expect(otpauthUrl("GuardOps", "a@b.co", "ABC")).toBe(
      "otpauth://totp/GuardOps%3Aa%40b.co?secret=ABC&issuer=GuardOps&algorithm=SHA1&digits=6&period=30",
    );
  });
});

describe("JWT (HS256 only)", () => {
  const jwt = new JwtSigner("x".repeat(40));

  it("signs and verifies", () => {
    const t = jwt.sign({ sub: "u1" }, 60);
    expect(jwt.verify(t)).toMatchObject({ sub: "u1", iss: "guardops", aud: "guardops-api" });
  });

  it("rejects expired tokens (after 30 s leeway)", () => {
    const t = jwt.sign({ sub: "u1" }, 60, Date.now() - 120_000);
    expect(jwt.verify(t)).toBeNull();
  });

  it("rejects a token signed with another key", () => {
    const other = new JwtSigner("y".repeat(40));
    expect(jwt.verify(other.sign({ sub: "u1" }, 60))).toBeNull();
  });

  it("rejects tampered payloads", () => {
    const [h, , s] = jwt.sign({ sub: "u1", rol: "GUARD" }, 60).split(".");
    const forged = Buffer.from(
      JSON.stringify({ sub: "u1", rol: "OWNER", iss: "guardops", aud: "guardops-api", exp: 9e9 }),
    ).toString("base64url");
    expect(jwt.verify(`${h}.${forged}.${s}`)).toBeNull();
  });

  it('rejects alg "none" and any other header', () => {
    const none = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    const [, p] = jwt.sign({ sub: "u1" }, 60).split(".");
    expect(jwt.verify(`${none}.${p}.`)).toBeNull();
    expect(jwt.verify("a.b")).toBeNull();
  });

  it("refuses short secrets", () => {
    expect(() => new JwtSigner("short")).toThrow();
  });
});

describe("data crypto", () => {
  const c = new DataCrypto("k".repeat(40));

  it("encrypts and decrypts (AES-GCM), with a fresh IV every time", () => {
    const a = c.encrypt("JBSWY3DPEHPK3PXP");
    expect(a).not.toBe(c.encrypt("JBSWY3DPEHPK3PXP"));
    expect(c.decrypt(a)).toBe("JBSWY3DPEHPK3PXP");
  });

  it("detects tampering", () => {
    const sealed = c.encrypt("secret").split(".");
    sealed[2] = Buffer.from("tampered").toString("base64url");
    expect(() => c.decrypt(sealed.join("."))).toThrow();
  });

  it("lookup hashes are keyed and namespaced", () => {
    const other = new DataCrypto("z".repeat(40));
    expect(c.lookupHash("email", "a@b.co").equals(c.lookupHash("email", "a@b.co"))).toBe(true);
    expect(c.lookupHash("email", "a@b.co").equals(other.lookupHash("email", "a@b.co"))).toBe(false);
    expect(c.lookupHash("email", "12345678").equals(c.lookupHash("activation", "12345678"))).toBe(
      false,
    );
  });

  it("compound tokens round-trip and only the hash of the secret is kept", () => {
    const tenant = "0190c7d2-1111-7aaa-8bbb-123456789abc";
    const row = "0190c7d2-2222-7aaa-8bbb-123456789abc";
    const { token, secretHash } = makeCompoundToken(tenant, row);
    const parsed = parseCompoundToken(token);
    expect(parsed).toMatchObject({ scope: tenant, rowId: row });
    expect(safeEqual(parsed!.secretHash, secretHash)).toBe(true);
    expect(token).not.toContain(secretHash.toString("hex"));
    expect(parseCompoundToken("garbage")).toBeNull();
    expect(parseCompoundToken(`${tenant}.${row}.short`)).toBeNull();
    expect(safeEqual(sha256("a"), sha256("b"))).toBe(false);
    expect(safeEqual(null, sha256("a"))).toBe(false);
  });

  it("activation codes are 8 digits", () => {
    for (let i = 0; i < 20; i++) expect(randomDigits(8)).toMatch(/^\d{8}$/);
  });
});

describe("lockout policy", () => {
  it("locks on the 5th wrong try for 15 minutes", () => {
    let row = { failedLogins: 0, lockedUntil: null as Date | null };
    const now = new Date("2026-12-02T12:00:00Z");
    for (let i = 1; i < MAX_FAILED_ATTEMPTS; i++) {
      row = afterFailure(row, now);
      expect(isLocked(row, now)).toBe(false);
    }
    row = afterFailure(row, now);
    expect(isLocked(row, now)).toBe(true);
    expect(isLocked(row, new Date(now.getTime() + 15 * 60_000 + 1))).toBe(false);
  });
});
