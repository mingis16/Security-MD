# Progress — hand-off note

**Where the code lives:** `C:\Users\USER\Projects\Security-MD` (moved 2026-12-02 after Windows wiped the old folder under `INetCache` — see DECISIONS D-020). GitHub: `mingis16/Security-MD`.

**Current phase:** 2 · Sites, staff (with salary), scheduling, patrol settings — **built on branch `phase-2` (from `phase-1`), awaiting founder review.** The founder approved the Phase 2 plan and its five choices on 2026-12-04 (DECISIONS D-021 … D-025).
**Next phase:** 3 · Guard app core. **Do not start without explicit OK.**

**Branches:** `main` ← `phase-1` is merged only after `pnpm test:integration` passes on the dev PC (D-021). `phase-2` builds on `phase-1`.

**Founder to-do:** Phase 0 UI-kit approval is still outstanding. Read the ⚠️ items D-012 … D-016 in DECISIONS.md, which are hard to reverse. Then do the Phase 2 checklist at the bottom.

---

## Phase 2 — done

**"Done when" (SPEC §18):** import 1,000 guards with salaries from CSV, draw 10 sites, set patrol intervals and generate a week's roster in minutes. This is proven end to end by `apps/api/test/phase2.int.test.ts` through the real API: 1,000 rows import in well under 2 minutes, and 10 sites × 2 patterns fill a full week (14 shifts per site, all staffed).

**Database** (`packages/db/migrations/0002_sites_staff_schedule.sql`). Every new table has RLS and a fixture in the isolation suite.

- `clients`, `sites` (PostGIS polygon boundary, checked valid in the DB, plus a centre point), `posts` (post orders), `checkpoints` (random 16-letter tag, encrypted secret).
- `user_site_scopes` (supervisor / client-viewer access) and `users.home_site_id`.
- `staff_compensation`: append-only salary history (minor units, allowances, reason, source manual/import).
- `roster_templates` → `shifts` → `shift_assignments`. **Postgres refuses overlapping bookings** for one guard (EXCLUDE constraint, D-024); a pattern can't make the same shift twice.
- `import_jobs`: the import preview and progress.

**Shared** (`packages/shared`, 94 tests)

- Time zones done properly (`zonedToUtc`, DST gaps and overlaps).
- Boundary checks in plain words: lines crossing, too small or too big, too many corners.
- Patrol settings inherited company → site → post, with where each value came from (D-029).
- Daily wage (fixed days, calendar days, scheduled shifts) in exact integer maths.
- Roster patterns (every day, some weekdays, N on / M off) and the conflict rules: overlap, second shift, rest, hours, switched-off guard.
- Spreadsheet row parsing: day-first dates, phone normalising, salary text.

**API** (`apps/api`)

- **Sites:**
  - clients;
  - sites with drawn boundaries — removing a site cancels its future shifts, and restoring it makes them again;
  - posts with post orders and patrol overrides;
  - checkpoints and printable QR posters (`GET /v1/sites/:id/posters`);
  - address search (`/v1/geo/search`, rate-limited).
- **Staff:**
  - list, search and filter;
  - quick add (name, badge, phone, site, pattern, salary in one go; their shifts appear straight away);
  - edit, switch off (this cancels future shifts), remove and restore, and unlink a phone.
- **Pay** (`/v1/staff/:id/pay`): current and upcoming salary, full history with who and why, and the daily wage this month. A change after the first salary needs a reason. Pay is hidden from anyone without `pay.read`.
- **Import:**
  - upload CSV or XLSX (up to 5,000 rows) → preview with new, updated and problem rows → "Import" queues a worker job → live progress;
  - a CSV list of problems to download;
  - updates by badge number (D-023, D-028).
- **Schedule:**
  - patterns (made 4 weeks ahead, D-025) and the week grid;
  - one-off shifts, assign, move, take off;
  - "+ second shift" (needs approval by default) and approve;
  - open shifts that a guard can claim, and the guard's own shifts (`/v1/me/shifts`) for Phase 3.
  - Warnings come back as `needs_confirmation` and blocks as 409, both in plain words.
- **Site scoping** for supervisors and client viewers (D-026), set in `PUT /v1/users/:id/sites`.
- **Company logo upload** (`PUT/GET/DELETE /v1/company/logo`). This replaces the Phase 1 STUB.
  - Fixed while doing it: the profile endpoint no longer trusts a logo key sent by the browser.
- **Building blocks behind interfaces:**
  - `Storage`: S3/MinIO, memory, or none (D-027);
  - `JobQueue`: BullMQ or memory;
  - `Geocoder`: Nominatim or none (D-022);
  - `PushNotifier`: a console STUB until Phase 7.

**Worker** (`apps/worker`)

- Staff import processor.
- Nightly roster top-up at 01:15 UTC. The scan across companies uses the platform role and is audited; the work for each company runs under RLS and is audited in that company's own log.

**Admin web** (`apps/admin`, 26 routes build)

- **Sites:**
  - list, clients, and the site editor with a **MapLibre map**: draw a shape or a circle, search for an address, an indoor switch and a GPS accuracy limit;
  - patrol settings that say where each value comes from;
  - posts and checkpoints;
  - a **QR poster print page** (one A4 page per checkpoint).
- **Staff:**
  - list (search, site and status filters, salary column only for pay roles);
  - **quick-add drawer** with a live daily-wage preview;
  - guard profile with a Details tab and a **Pay tab** (live preview, salary history, reason required);
  - **import wizard** (template → upload → check → import, with progress).
- **Schedule:**
  - week grid per site; **drag a guard onto a shift**, drag between shifts to move;
  - "Are you sure?" for warnings, and a red box explaining refusals;
  - second shift, approve, offer as an open shift, one-off shifts;
  - pattern editor.
- **Settings:**
  - Users & roles → **Sites** button for supervisors and client viewers;
  - Company & branding → **logo upload**.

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

| Check                                                                                             | Where              | Result                                                                               |
| ------------------------------------------------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------ |
| `pnpm format:check`, `lint`, `typecheck` (all 26 turbo tasks)                                     | dev PC             | ✅                                                                                   |
| Unit tests (shared 94 · api 51 · admin 23 · ui-tokens 14 · guard 6 · worker 3 · db 2)             | dev PC             | ✅                                                                                   |
| `next build` (admin, 26 routes)                                                                   | dev PC             | ✅                                                                                   |
| CI on `phase-2` (lint, typecheck, unit, build, DB + API integration incl. **Phase 2 end to end**) | GitHub CI (Docker) | ✅ (run 47297303821, commit 31dec0b)                                                 |
| Integration tests on the dev PC (needed before merging `phase-1` → `main`, D-021)                 | dev PC             | ⏳ the Postgres/Timescale image (1.5 GB) is still downloading on the slow connection |
| Manual click-through in a browser                                                                 | —                  | ⏳ founder checklist below                                                           |

## Stubs (STUB-labelled, visible in UI/logs)

| Stub                                          | Where                                            | Real work in |
| --------------------------------------------- | ------------------------------------------------ | ------------ |
| Demo seed                                     | `pnpm db:seed` → `packages/db/scripts/seed.ts`   | Phase 6      |
| Simulator                                     | `pnpm simulate` → `tools/simulator`              | Phase 6      |
| Telemetry exporters (OTel/Sentry)             | `apps/api/src/telemetry.ts` logs STUB if env set | Phase 10     |
| Admin Home numbers ("—") + banner             | `(agency)/home`                                  | Phases 3–7   |
| Client portal page                            | placeholder with STUB banner                     | Phase 8      |
| Platform plans, billing, usage, impersonation | not built                                        | Phase 9      |
| Settings → Notifications / Alerts / Holidays  | cards marked "Coming in a later phase (STUB)"    | Phases 7–8   |
| Guard app sign-in screens (activation + PIN)  | API only                                         | Phase 3      |
| Push to guards (new shift, open shift, moved) | `ConsolePushNotifier` logs `STUB push`           | Phase 7      |
| Guard app: my shifts / claim open shift       | API only (`/v1/me/shifts`, `/v1/me/open-shifts`) | Phase 3      |
| Guard kit screen (no server calls)            | `apps/guard/app/index.tsx`                       | Phase 3      |

## Known gaps / decisions to revisit

- An access token stays valid up to 15 minutes after a role change or switch-off (sessions are revoked; refresh then fails).
- The tenant status cache is per API process (15 s), so a suspension takes effect within 15 s.
- The guard activation code is issued by the API, but there is no button for it on the staff profile yet. It comes with the guard app sign-in screens in Phase 3.
- Address search uses public OpenStreetMap Nominatim (1 request a second). Fine for a pilot; switch to a paid geocoder before scale (D-022).
- The schedule grid shows one site at a time. A multi-site view comes with Today/Live in Phase 4.
- Allowances can be stored with a salary (API), but the Pay tab doesn't edit them yet. They are needed for payroll in Phase 8.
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

## Phase 2 manual checklist (after the Phase 1 one; keep `pnpm dev` running — the worker does imports)

1. Run `pnpm db:migrate` again. It adds the Phase 2 tables.
2. **Sites → Clients → Add client** (e.g. "Sierra Bank").
3. **Sites → Add site.** Type an address and press **Find** (needs `GEOCODER=nominatim`), or move the map by hand.
   - Press **Draw shape**, tap 4 corners, then **Finish shape** → **Save site**.
   - Try drawing a "bow tie" (lines crossing). It is refused in plain words.
4. Add a second site with **Draw circle** and the size slider.
5. On a site:
   - rename "Main post" and type post orders;
   - tick **Use different patrol settings at this post** and choose 20 minutes;
   - add 3 checkpoints → **Print QR posters** (one poster per page in print preview).
6. **Staff → Import spreadsheet → Download template.**
   - Fill about 20 rows (include one with no badge number and one with a site name that doesn't exist).
   - Upload it: check the preview numbers and the problem list → **Import**, and watch the progress bar.
   - Download the list of problems.
7. Import the same file again. Nobody is doubled; they show as **Updated**.
8. **Staff → Add guard** (quick add):
   - type a salary and watch "Daily wage this month: … (… ÷ 26 days)" change;
   - pick a site and a pattern (after step 9) and save.
9. **Schedule:**
   - pick a site → **New shift pattern** "Day", 06:00, 12 hours, every day, tick 2 guards → **Save and make shifts**. The next 4 weeks fill in.
   - Add a "Night" 18:00 pattern with other guards.
10. **Schedule, drag and drop:**
    - drag a guard who already works Day at another site onto this site's Day shift → red box: already booked;
    - on a Day guard, press **+** (second shift) → "Are you sure?" lists the warnings → yes → **Approve** appears.
11. **Guard profile → Pay tab:** set a new salary. Saving without a reason is not allowed. The history shows who changed it and why.
12. **Settings → Users & roles:**
    - invite a Supervisor and give them one site with **Sites**;
    - sign in as them: they see only that site and its guards, and no salaries.
13. **Settings → Company & branding → Add logo** (PNG or JPG, under 1 MB). Try a renamed text file: it is refused.
14. **Settings → Activity log** shows the site, staff, pay, import and schedule changes.

## Next

Phase 3: guard app core (language picker and read-aloud, activation and device binding, the Home screen with the giant button, clock in/out with selfie + liveness). **Waiting for the founder's OK.**
