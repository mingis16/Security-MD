/**
 * Password and PIN hashing with Argon2id (spec §4 Auth), using Node's built-in implementation
 * (node:crypto `argon2`, Node ≥ 24.7) — no native add-on to compile on Windows or in Docker.
 *
 * Parameters follow the OWASP recommendation for Argon2id: m = 19 MiB, t = 2, p = 1.
 * Hashes are stored in the standard PHC string format, so they stay portable to other Argon2 libraries:
 *   $argon2id$v=19$m=19456,t=2,p=1$<salt>$<hash>
 */
import * as crypto from "node:crypto";

interface Argon2Params {
  message: string | Buffer;
  nonce: Buffer;
  parallelism: number;
  tagLength: number;
  memory: number;
  passes: number;
}
type Argon2Fn = (
  algorithm: "argon2id",
  params: Argon2Params,
  callback: (err: Error | null, derivedKey: Buffer) => void,
) => void;

const nodeArgon2 = (crypto as unknown as { argon2?: Argon2Fn }).argon2;

function argon2id(params: Argon2Params): Promise<Buffer> {
  if (!nodeArgon2) throw new Error("Node.js ≥ 24.7 is required (crypto.argon2 is missing).");
  return new Promise((resolve, reject) => {
    nodeArgon2("argon2id", params, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

const DEFAULTS = { memory: 19_456, passes: 2, parallelism: 1, tagLength: 32 } as const;

const b64 = (buf: Buffer) => buf.toString("base64").replace(/=+$/, "");

export async function hashSecret(plain: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const hash = await argon2id({ message: plain, nonce: salt, ...DEFAULTS });
  return `$argon2id$v=19$m=${DEFAULTS.memory},t=${DEFAULTS.passes},p=${DEFAULTS.parallelism}$${b64(salt)}$${b64(hash)}`;
}

const PHC_RE = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;

/** Constant-time check of `plain` against a stored PHC hash. Malformed hashes simply fail. */
export async function verifySecret(stored: string, plain: string): Promise<boolean> {
  const m = PHC_RE.exec(stored);
  if (!m) return false;
  const [, memory, passes, parallelism, saltB64, hashB64] = m;
  const expected = Buffer.from(hashB64!, "base64");
  const actual = await argon2id({
    message: plain,
    nonce: Buffer.from(saltB64!, "base64"),
    memory: Number(memory),
    passes: Number(passes),
    parallelism: Number(parallelism),
    tagLength: expected.length,
  });
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

let dummy: Promise<string> | undefined;
/**
 * Spends the same time as a real check when the account doesn't exist, so response times don't reveal
 * which emails are registered.
 */
export async function burnVerifyTime(plain: string): Promise<void> {
  dummy ??= hashSecret("not-a-real-account");
  await verifySecret(await dummy, plain);
}
