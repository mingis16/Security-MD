# Security review checklist

Phase 10 review (SPEC §16, DECISIONS D-114), 2026-12-08. Re-run this list before going live and after any big change. ✅ = checked and in place · ⚠️ = accepted gap (see "Open items") · 🔧 = fixed in Phase 10.

## Requests and errors

| Check                                                                        | State | Where                                               |
| ---------------------------------------------------------------------------- | ----- | --------------------------------------------------- |
| Every request body, query and phone payload checked with zod                 | ✅    | `packages/shared` schemas, Nest pipes               |
| Errors are RFC 9457 `application/problem+json`, never stack traces           | ✅    | `apps/api/src/common` filter, tests                 |
| Body size capped (1 MB JSON, 5 MB files, 20 MB at the proxy)                 | ✅    | `bootstrap.ts`, `Caddyfile`                         |
| File uploads checked by content (logo / photo magic bytes), not by the name  | ✅    | company + attendance services                       |
| Client IP for rate limits can't be faked with `X-Forwarded-For`              | 🔧    | `TRUST_PROXY_HOPS` (D-110); was "trust every proxy" |
| API reference pages (`/docs`) off in production                              | 🔧    | `API_DOCS` (D-114); CI checks `/docs` answers 404   |
| Rate limits per IP, per phone and per company; can't be switched off in prod | ✅    | `rate-limit.service.ts`, env check                  |
| Idempotency on every phone write (event ids, batch ids)                      | ✅    | attendance / pings / patrol services                |

## Sign-in and sessions

| Check                                                                      | State | Where                                   |
| -------------------------------------------------------------------------- | ----- | --------------------------------------- |
| Authenticator (TOTP) required for owner, admin, payroll and platform roles | ✅    | auth module, Phase 1 tests              |
| Lockout after wrong passwords / PINs                                       | ✅    | auth module                             |
| Sessions listed and revocable; role change or switch-off ends sessions     | ✅    | ⚠️ access token lives up to 15 min      |
| Cookies `HttpOnly`, `Secure` in production, `SameSite`; CSRF token         | ✅    | `auth/cookies.ts`, `auth.guard.ts`      |
| API refuses to start in production with dev secrets or memory storage      | ✅    | `config/env.ts`                         |
| Guard phone: hardware key, every event signed, server checks signature     | ✅    | Phase 3–4 (native module not yet built) |
| Support view: one-time link, read-only, time-limited, every page recorded  | ✅    | Phase 9                                 |

## Data and tenancy

| Check                                                                        | State | Where                                             |
| ---------------------------------------------------------------------------- | ----- | ------------------------------------------------- |
| Row-level security on every company table; isolation suite covers each one   | ✅    | `isolation.int.test.ts` (incl. `integrity_seals`) |
| Three database roles: app (RLS), platform (audited), migrator (schema owner) | ✅    | `initdb/01-roles.sh`, production compose          |
| Attendance events and activity logs append-only                              | ✅    | triggers (Phase 1, 4)                             |
| Nightly integrity seals show edits made straight in the database             | 🔧    | D-116                                             |
| Salary and pay limited by role; exports and changes in the activity log      | ✅    | Phase 2, 8                                        |
| Files in a private bucket; links expire (10 min for photos)                  | ✅    | `storage.ts`                                      |
| Location only during a shift (app and server)                                | ✅    | Phase 6                                           |
| Personal data export / delete on request                                     | ✅    | Phase 8 (PRIVACY.md)                              |

## Servers and dependencies

| Check                                                                           | State | Where                                        |
| ------------------------------------------------------------------------------- | ----- | -------------------------------------------- |
| HTTPS everywhere; HSTS; certificates renewed automatically                      | 🔧    | `Caddyfile`                                  |
| Postgres and Redis not reachable from the internet; Redis has a password        | 🔧    | `docker-compose.prod.yml`                    |
| Containers run as the unprivileged `node` user; no secrets in images            | 🔧    | `Dockerfile`, `.dockerignore`                |
| Security headers: API (helmet), admin (CSP frame/base/form/object, Permissions) | 🔧    | `bootstrap.ts`, `next.config.ts` (D-114)     |
| Dependency scan in CI fails on high / critical                                  | ✅    | `pnpm audit --prod --audit-level=high`       |
| Spreadsheet library's old sub-packages replaced by patched versions             | 🔧    | `pnpm-workspace.yaml` overrides (D-114)      |
| Backups nightly, copied off the server, restore drilled                         | 🔧    | `infra/backup`, `backup-restore.int.test.ts` |

## Open items (accepted for the pilot; revisit before many companies)

- ⚠️ The admin website's Content-Security-Policy does not restrict scripts (Next.js inlines its own scripts; a nonce-based policy needs every page to render per request). The other CSP parts and `X-Frame-Options: DENY` are set.
- ⚠️ `pnpm audit` lists 5 **moderate** findings (`glob`, `minimatch`) inside the guard app's **test tools** (jest via Expo). They don't ship to servers or phones.
- ⚠️ An access token stays valid up to 15 minutes after a role change or switch-off.
- ⚠️ A phone app that never reports a safety check stays "not checked" (D-040). Google Play Integrity needs the founder's Google project (RUNBOOK).
- ⚠️ A printed QR code is a bearer secret (D-044); a clock-in always needs a face photo.
- ⚠️ Error tracking is built (Sentry / GlitchTip, D-109) but only works once a project DSN is set (`SENTRY_DSN`). Until then errors are in the JSON logs and the console Health page. Traces (OpenTelemetry) are not built.
- ⚠️ No outside penetration test yet. Recommended before large customers (see the go-live list).
