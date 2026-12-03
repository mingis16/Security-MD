/**
 * Web sessions use httpOnly cookies (spec §4 Auth) plus a double-submit CSRF token (spec §16):
 * - access cookie (15 min) and refresh cookie (path-limited to the refresh endpoint) are httpOnly;
 * - the CSRF cookie is readable by the admin app, which echoes it in the X-CSRF-Token header on every
 *   write. Another site can't read our cookie, so it can't forge the header.
 * Agency staff and platform staff use different cookie names, so both can be signed in in one browser.
 */
import { COOKIE_ACCESS, COOKIE_CSRF, COOKIE_REFRESH } from "@guardops/shared";
import type { FastifyReply } from "fastify";
import type { Env } from "../config/env.js";
import { randomToken } from "./crypto/secrets.js";
import { ACCESS_TTL_S } from "./tokens.service.js";

export type CookieRealm = "tenant" | "platform";

export function cookieNames(realm: CookieRealm) {
  return realm === "tenant"
    ? { access: COOKIE_ACCESS, refresh: COOKIE_REFRESH, refreshPath: "/v1/auth" }
    : {
        access: `${COOKIE_ACCESS}_p`,
        refresh: `${COOKIE_REFRESH}_p`,
        refreshPath: "/v1/platform/auth",
      };
}

function base(env: Env) {
  return {
    secure: env.COOKIE_SECURE,
    sameSite: "lax" as const,
    ...(env.COOKIE_DOMAIN ? { domain: env.COOKIE_DOMAIN } : {}),
  };
}

export function setSessionCookies(
  reply: FastifyReply,
  env: Env,
  realm: CookieRealm,
  tokens: { accessToken: string; refreshToken: string; refreshTtlS: number },
): void {
  const n = cookieNames(realm);
  void reply.setCookie(n.access, tokens.accessToken, {
    ...base(env),
    httpOnly: true,
    path: "/",
    maxAge: ACCESS_TTL_S,
  });
  void reply.setCookie(n.refresh, tokens.refreshToken, {
    ...base(env),
    httpOnly: true,
    path: n.refreshPath,
    maxAge: tokens.refreshTtlS,
  });
  void reply.setCookie(COOKIE_CSRF, randomToken(24), {
    ...base(env),
    httpOnly: false,
    path: "/",
    maxAge: tokens.refreshTtlS,
  });
}

export function clearSessionCookies(reply: FastifyReply, env: Env, realm: CookieRealm): void {
  const n = cookieNames(realm);
  void reply.clearCookie(n.access, { ...base(env), path: "/" });
  void reply.clearCookie(n.refresh, { ...base(env), path: n.refreshPath });
}
