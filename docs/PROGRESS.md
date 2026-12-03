# Progress — hand-off note

**Where the code lives:** `C:\Users\USER\Projects\Security-MD` (moved 2026-12-02 after Windows wiped the old folder under `INetCache` — see DECISIONS D-020). GitHub: `mingis16/Security-MD`.

**Current phase:** 1 · Tenancy, auth, roles, audit, onboarding wizard — **built on branch `phase-1`, awaiting founder review.**
The founder authorised building Phase 1 without the usual plan-approval stop while they were away (2026-12-02). `main` is untouched until they approve the merge.
**Next phase:** 2 · Sites, staff (with salary), scheduling, patrol settings. **Do not start without explicit OK.**

**Founder to-do:** Phase 0 UI-kit approval is still outstanding. Read the ⚠️ items D-012 … D-016 in DECISIONS.md, which are hard to reverse.

---

## Phase 1 — done

**Database** (`packages/db/migrations/0001_tenancy_auth.sql`)

- Tenant tables, all with `tenant_id NOT NULL`, forced RLS and `tenant_id`-first indexes: `users`, `devices`, `sessions`, `invitations`, `audit_logs` (append-only).
- `tenants` has its own RLS policy (`id = current tenant`). The app role can edit only profile and settings columns, never status or plan.
- `auth_lookups` is the one global table read before the tenant is known. It holds HMAC keys only (D-012).
- Platform tables (`platform_users`, `platform_sessions`, `platform_audit_logs`) can't be reached by the app role at all.
- Every table lists its fields in the Drizzle schema (`packages/db/src/schema`).

**Isolation suite** (`packages/db/test/isolation.int.test.ts`) discovers every table from the live schema and fails if any of these is missing or broken:

- the fixture row for each tenant table, `tenant_id NOT NULL`, forced RLS, the standard policy, and indexes that lead with `tenant_id`;
- the cross-tenant checks: SELECT, INSERT, UPDATE, DELETE and moving a row to another tenant must all fail;
- the special rules for the `tenants` table, the platform tables and the append-only audit log.

**Shared** (`packages/shared`)

- **Permission matrix** (§6): pay is visible to OWNER, ADMIN and PAYROLL only. Also `canAssignRole` (only an OWNER can make an OWNER) and the MFA-required roles.
- **`TenantSettings` schema** with the spec's recommended defaults, plus per-step wizard schemas and country presets (West Africa first).
- Sign-in DTOs, new plain-words error codes, and 70 unit tests.

**API** (`apps/api`, now ES modules)

- **Auth:**
  - Argon2id (built into Node 24) and our own HS256 JWT with 15-minute access tokens.
  - Rotating refresh tokens stored hashed; reusing an old one is detected.
  - httpOnly cookies + CSRF for the web, Bearer tokens for phones.
  - TOTP MFA (required for owner, admin, payroll and platform roles), lockout after 5 tries for 15 minutes, Redis rate limits.
  - Session list and revoke.
- **Guards:** an admin issues an 8-digit activation code (valid 72 h, one use). Activation binds the phone and revokes any old phone; after that the guard signs in with a PIN.
- **Company:** profile, full settings and the 6-step onboarding wizard (`PUT /v1/company/onboarding/:step`). Every change is audited with what changed.
- **Users & invitations:** list, invite by email (token in the URL fragment), resend, cancel, change role, switch off. Guard rails: you can't edit yourself, and the last owner can't be removed.
- **Audit log viewer API** with keyset pagination.
- **Platform console API:**
  - platform staff sign-in, with MFA always required;
  - create a company (trial plus an owner invitation), list companies, suspend, reactivate or archive.
  - Every use of the cross-tenant role is written to `platform_audit_logs`.
- **Global auth guard:**
  - every route needs sign-in unless marked `@Public()`;
  - permissions are checked against the shared matrix;
  - a suspended company is read-only for staff and blocked for guards.
- **Email:** console mailer, or SMTP via Mailpit or any relay.
- **Super-admin bootstrap:** `pnpm --filter @guardops/api platform:bootstrap -- --email … --name "…"`.

**Admin web** (`apps/admin`)

- `/login` and `/platform/login`: password, then the authenticator QR code on first sign-in, or the 6-number code.
- `/invite#…`: accept an invitation (name and password).
- `/onboarding`: the 6-step wizard, with big choice cards, "Recommended" tags and a live daily-wage example. New owners are sent here first.
- **Settings:**
  - Company & branding, Shift rules, Patrols, Pay rules;
  - Users & roles (invite, change role, switch off, pending invites);
  - Activity log.
  - Notifications, Alerts and Holidays are labelled as later-phase STUBs.
- `/platform`: the Companies list, with create, pause and reactivate.
- **Agency shell:** a user menu with sign-out and a "paused company" banner.

**Repo health fixes found by the first real full install:**

- The API and worker are now ES modules, because NestJS 12 is ESM-only.
- pnpm 12 settings moved to `pnpm-workspace.yaml` (`nodeLinker: hoisted` and approved build scripts).
- The full lockfile is committed.
- `tokens.css` is committed and Prettier leaves it alone.
- The guard tests were updated for RNTL 14's async API.
- The CI audit job no longer tries to cache.

## Verification status (what actually ran)

| Check                                                                                                                                                              | Where              | Result                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------ | ----------------------------------------------------------------------------------- |
| `pnpm format:check`, `lint`, `typecheck`                                                                                                                           | dev PC + GitHub CI | ✅                                                                                  |
| Unit tests (shared 70 · api 45 · admin 16 · ui-tokens 14 · guard 6 · worker 3 · db 2)                                                                              | dev PC + GitHub CI | ✅                                                                                  |
| `next build` (admin, 17 routes)                                                                                                                                    | dev PC + GitHub CI | ✅                                                                                  |
| DB integration: foundation + **tenant isolation suite**                                                                                                            | GitHub CI (Docker) | ✅                                                                                  |
| API integration: **full Phase 1 flow** (platform creates company → owner MFA + wizard → invites admin & supervisor → guard activation/PIN → lockouts → suspension) | GitHub CI (Docker) | ✅                                                                                  |
| Integration tests on the dev PC                                                                                                                                    | —                  | ⏳ Docker isn't installed yet: Windows 21H2 → 26H2 upgrade in progress (2026-12-03) |
| Manual click-through in a browser                                                                                                                                  | —                  | ⏳ needs Docker (Postgres/Redis) on the dev PC                                      |

## Stubs (STUB-labelled, visible in UI/logs)

| Stub                                          | Where                                            | Real work in             |
| --------------------------------------------- | ------------------------------------------------ | ------------------------ |
| Demo seed                                     | `pnpm db:seed` → `packages/db/scripts/seed.ts`   | Phase 6                  |
| Simulator                                     | `pnpm simulate` → `tools/simulator`              | Phase 6                  |
| Telemetry exporters (OTel/Sentry)             | `apps/api/src/telemetry.ts` logs STUB if env set | Phase 10                 |
| Admin Home numbers ("—") + banner             | `(agency)/home`                                  | Phases 3–7               |
| Client portal page                            | placeholder with STUB banner                     | Phase 8                  |
| Platform plans, billing, usage, impersonation | not built                                        | Phase 9                  |
| Logo upload (wizard + Company settings)       | text marked STUB                                 | Phase 2 (object storage) |
| Settings → Notifications / Alerts / Holidays  | cards marked "Coming in a later phase (STUB)"    | Phases 7–8               |
| Guard app sign-in screens (activation + PIN)  | API only                                         | Phase 3                  |
| Guard kit screen (no server calls)            | `apps/guard/app/index.tsx`                       | Phase 3                  |

## Known gaps / decisions to revisit

- An access token stays valid up to 15 minutes after a role change or switch-off (sessions are revoked; refresh then fails).
- The tenant status cache is per API process (15 s), so a suspension takes effect within 15 s.
- Guards can't be created from the UI yet (Phase 2 staff). The activation-code endpoint exists, and the flow is covered by the integration test.
- `user_site_scopes` (supervisor/client scoping) arrives with sites in Phase 2.
- One email = one company (D-012).

## Manual test checklist (once Docker runs on the dev PC)

1. `cp .env.example .env` → `pnpm dev:services` → `pnpm db:migrate` → `pnpm dev`.
2. `pnpm --filter @guardops/api platform:bootstrap -- --email you@example.com --name "Your Name"`. Copy the one-time password it prints.
3. Open http://localhost:3000/platform/login → sign in → scan the QR code with an authenticator app → type the code.
4. **New company:** create one with an owner email of your own.
5. Open http://localhost:8025 (Mailpit) → open the invitation → set a name and password.
6. Sign in at http://localhost:3000/login. You must set up the authenticator; you then land on the wizard.
7. Finish all 6 steps (try Back, and try an invalid patrol interval). You land on Home.
8. **Settings → Users & roles → Invite person** (Supervisor). Accept from Mailpit in a private window and sign in: no MFA is needed for a supervisor, and Pay rules / Activity log are hidden.
9. As the owner: change the supervisor's role, then switch them off. Their session ends.
10. **Settings → Activity log** shows every step above.
11. **Platform → Pause** the company. The owner sees the "paused" banner and Save buttons disappear. Reactivate, and editing works again.
12. Five wrong passwords → "Too many wrong tries" for 15 minutes.

## Next

Phase 2: sites and boundaries, staff with salary and the live daily wage, bulk import, scheduling and patrol overrides. **Waiting for the founder's OK.**
