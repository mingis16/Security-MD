/**
 * Office sign-in for k6: e-mail + password, then the authenticator code (MFA is required for owners).
 *
 * First run on a fresh demo company: the owner has no authenticator yet, so this sets one up and
 * prints its secret — pass it next time with -e MFA_SECRET=… (it is also what you would type into an
 * authenticator app). A code can be used once (replay protection), so a test signs in ONCE in
 * `setup()` and every virtual user shares that session (`useSession`).
 */
import { fail } from "k6";
import crypto from "k6/crypto";
import http from "k6/http";
import { API } from "./guard.js";

export const ORIGIN = __ENV.ORIGIN || "http://localhost:3000";
const json = { "content-type": "application/json", origin: ORIGIN };

function base32(s) {
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of s.replace(/=+$/, "").toUpperCase()) {
    value = (value << 5) | A.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return new Uint8Array(out).buffer;
}

/** RFC 6238 code (SHA-1, 6 digits, 30 s) for `secret` at `at` ms. */
export function totp(secret, at = Date.now()) {
  const step = Math.floor(at / 30_000);
  const msg = new Uint8Array(8);
  let c = step;
  for (let i = 7; i >= 0; i--) {
    msg[i] = c & 255;
    c = Math.floor(c / 256);
  }
  const hex = crypto.hmac("sha1", base32(secret), msg.buffer, "hex");
  const mac = hex.match(/../g).map((h) => parseInt(h, 16));
  const o = mac[19] & 15;
  const bin = ((mac[o] & 127) << 24) | (mac[o + 1] << 16) | (mac[o + 2] << 8) | mac[o + 3];
  return String(bin % 1_000_000).padStart(6, "0");
}

/** Signs in and returns the session cookies ({ name: value }) to share with every VU. */
export function signIn(email, password) {
  const r = http.post(`${API}/v1/auth/login`, JSON.stringify({ email, password }), {
    headers: json,
    tags: { name: "login" },
  });
  if (r.status !== 200) fail(`sign-in: ${r.status} ${r.body}`);
  let next = r.json("next");
  const mfaToken = r.json("mfaToken");
  let secret = __ENV.MFA_SECRET;
  if (next === "mfa_setup") {
    const s = http.post(`${API}/v1/auth/mfa/setup`, JSON.stringify({ mfaToken }), {
      headers: json,
    });
    if (s.status !== 200) fail(`MFA setup: ${s.status} ${s.body}`);
    secret = s.json("secret");
    console.warn(`New authenticator for ${email}. Next runs: -e MFA_SECRET=${secret}`);
    const c = http.post(
      `${API}/v1/auth/mfa/confirm`,
      JSON.stringify({ mfaToken, code: totp(secret) }),
      { headers: json },
    );
    if (c.status !== 200) fail(`MFA confirm: ${c.status} ${c.body}`);
    next = c.json("next");
  } else if (next === "mfa_verify") {
    if (!secret) fail(`${email} has an authenticator: run with -e MFA_SECRET=…`);
    const v = http.post(
      `${API}/v1/auth/mfa/verify`,
      JSON.stringify({ mfaToken, code: totp(secret) }),
      { headers: json },
    );
    if (v.status !== 200) fail(`MFA code: ${v.status} ${v.body} (same 30 s as the last run? wait)`);
    next = v.json("next");
  }
  if (next !== "done") fail(`sign-in stopped at "${next}"`);
  const jar = http.cookieJar().cookiesForURL(API);
  return Object.fromEntries(Object.entries(jar).map(([k, v]) => [k, v[0]]));
}

/** Puts the shared session cookies into this VU's cookie jar (call at the start of each iteration). */
export function useSession(cookies) {
  // k6 empties each VU's cookie jar at the start of every iteration, so set them every time.
  const jar = http.cookieJar();
  for (const [k, v] of Object.entries(cookies)) jar.set(API, k, v);
}

export const ownerEmail = () => __ENV.OWNER_EMAIL || "owner@demo.guardops.test";
export const ownerPassword = () => __ENV.OWNER_PASSWORD || "demo-owner-password";
