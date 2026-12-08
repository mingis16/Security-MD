# Decisions log

Format: **context → decision → why**. Newest at the bottom. Locked decisions from SPEC §4 are not repeated here.

---

### D-001 · Versions (Phase 0, 2026-12-01)

**Context.** SPEC §1.7 asks for the latest stable dependencies. At project start the latest were: Node 24 LTS, pnpm 12, Turborepo 2.11, NestJS 12, Next.js 16, React 19.3, Expo SDK 58 (React Native 0.88), Drizzle ORM 0.45, zod 4, Vitest 5, ESLint 10, Tailwind 4 (admin) and NativeWind 4.2 (guard).

**Decision.** Use them. Expo-managed packages are pinned to the versions in the SDK 58 `bundledNativeModules.json`. React is pinned to `19.3.0` in both admin and guard, so the hoisted install has one copy.

**Why.** Latest stable, per the spec. A single React copy avoids "invalid hook call" errors in a hoisted monorepo.

### D-002 · pnpm `node-linker=hoisted`

**Context.** React Native's Metro bundler and many native modules assume a flat `node_modules`.

**Decision.** Set `node-linker=hoisted` for the whole workspace.

**Why.** It's the most reliable setup for Expo in a pnpm monorepo. The cost is weaker protection against phantom dependencies. Lint and typecheck still catch most of them.

### D-003 · TypeScript pinned to 6.0.x, not 7.x

**Context.** TypeScript 7.0, the native Go compiler, is the `latest` tag. typescript-eslint 8.74 supports only `<6.1`, and tsup's declaration build and Next's type plugin rely on the JS compiler API, which 7.0 doesn't ship yet.

**Decision.** Pin `typescript@~6.0.0` across the repo.

**Why.** It's the newest version the whole toolchain supports. Revisit once typescript-eslint supports 7.x. That will be a single-line change.

### D-004 · Migrations: Drizzle journal + hand-written SQL

**Context.** RLS policies, triggers, PostGIS and Timescale DDL are beyond what Drizzle's schema DSL can express.

**Decision.**

- Drizzle-kit generates plain table DDL.
- Anything advanced goes into hand-written SQL migrations in the same `packages/db/migrations` journal, applied in order by Drizzle's migrator.
- Reusable helpers live in schema `app`:
  - `app.current_tenant_id()`
  - `app.enable_tenant_rls(tbl)`
  - `app.make_append_only(tbl)`
  - `app.track_updated_at(tbl)`
  - `app.forbid_mutation()`

**Why.** There is one ordered migration history and one tool, and every tenant table gets exactly the same policy.

### D-005 · Three database roles

**Context.** SPEC §7 requires a non-superuser app role without `BYPASSRLS`, plus a separate, explicitly named role for cross-tenant code.

**Decision.**

- `guardops_migrator` owns the schema and runs migrations.
- `guardops_app` is used for all tenant requests: `NOSUPERUSER NOBYPASSRLS`.
- `guardops_platform` is used for platform and worker cross-tenant paths: `BYPASSRLS`, and every use is audit-logged from Phase 1.

RLS is `FORCE`d, so even the table owner obeys it. Missing tenant context ⇒ `app.current_tenant_id()` is NULL ⇒ no rows.

**Why.** It's defence in depth: a bug in the app's query code cannot read another tenant's data.

### D-006 · Integration tests: Testcontainers, mandatory in CI, skippable locally

**Context.** The dev laptop may not have Docker. The spec forbids weakening tests.

**Decision.** DB integration tests live in `*.int.test.ts` and run via `pnpm test:integration`. In CI (`CI=true`) a missing Docker is a hard failure. Locally the suite is skipped with a loud warning.

**Why.** CI stays the source of truth, and local unit-test work isn't blocked.

### D-007 · Tailwind v4 in admin, Tailwind v3 for NativeWind

**Context.** NativeWind 4.x compiles with Tailwind v3. The admin app uses Tailwind v4, which is configured in CSS.

**Decision.** `packages/ui-tokens` is the single source of truth. It generates `tokens.css` (Tailwind v4 `@theme`) for admin and a Tailwind v3 preset (`nativewind-preset.cjs`) for the guard app. A test fails if `tokens.css` is out of date.

**Why.** Both apps get identical values without hand-copying.

### D-008 · Guard app Phase 0 preview runs in Expo Go

**Context.** SPEC §4 says dev builds via EAS, not Expo Go. But the Phase 0 kit uses no custom native code, and the founder has Expo Go installed.

**Decision.** Phase 0 can be previewed in Expo Go. From Phase 3, when native modules for keystore, integrity and ML Kit arrive, we switch to EAS dev builds as the spec requires.

**Why.** It's the fastest way for the founder to review the look today, and it doesn't change the architecture.

### D-009 · Admin route groups

**Context.** SPEC §4 puts the agency admin, client portal and platform console in one Next.js app, in separate route groups.

**Decision.**

- `(agency)` is served under `/home`, `/staff`, … with the sidebar shell.
- `(client)` is served under `/portal`.
- `(platform)` is served under `/platform`.
- `/dev/ui` is the design kit. It is hidden in production unless `ENABLE_DEV_UI=true`.

**Why.** URLs stay simple, and each surface gets its own layout and auth guard, added in Phase 1.

### D-010 · Daily-wage rounding

**Context.** SPEC §11.2 says "round half-up to the currency's minor unit, and document the rounding."

**Decision.** `divRoundHalfUp(n, d)` rounds half away from zero on `bigint` minor units. It's used for every pay division, and the live preview uses the same function.

**Why.** It's exact, it's identical on server, admin and app, and it never uses floats.

---

## Phase 1 (2026-12-02) — built while the founder was away; items marked ⚠️ need founder review

### D-011 · Enums as text + CHECK, not Postgres enum types

**Context.** Roles, statuses and kinds will gain values over time. **Decision.** `text` columns with `CHECK (… IN …)`; the TypeScript source of truth is `packages/shared/src/enums.ts`. **Why.** Adding a value is a one-line migration; Postgres enum types can't drop values and complicate migrations.

### D-012 · ⚠️ One email = one account across the whole platform; global `auth_lookups` table

**Context.** Sign-in starts before we know the company, but RLS hides users until the tenant is set. **Decision.** A global table `auth_lookups` maps an HMAC of the email (or of a guard activation code) to `(tenant_id, user_id)`. It stores no readable emails or codes. Consequence: an email address can belong to only one company. **Why.** Staff type just email + password (no "company code" field — simpler for low-literacy admins), and no cross-tenant role is used in the request path. **Review:** if one person must work for two agencies with one email, we'd add a company picker instead.

### D-013 · ⚠️ Platform staff in separate tables

**Decision.** `platform_users`, `platform_sessions`, `platform_audit_logs` instead of `users.tenant_id = null`. The app DB role has **no** access to them. **Why.** Keeps `tenant_id NOT NULL` + RLS true for every tenant table with no special cases.

### D-014 · ⚠️ Auth details

- Argon2id via Node 24's built-in `crypto.argon2` (m=19 MiB, t=2, p=1, PHC format) — no native add-on.
- Access tokens: HS256 JWT, 15 min, own ~40-line implementation (the popular library is ESM-only; our API is CommonJS). Only `alg: HS256` is accepted.
- Refresh tokens: `<tenantId>.<sessionId>.<secret>`, only sha256(secret) stored, rotated on every use. An old token reused after a 60 s grace window revokes the session ("reuse detected"). Idle lifetime: web 7 days, guard phone 60 days.
- Web: httpOnly cookies + double-submit CSRF header. Phone: Bearer tokens.
- MFA: TOTP (RFC 6238), required for OWNER, ADMIN, PAYROLL and platform roles; secrets AES-256-GCM encrypted; codes can't be replayed.
- Lockout: 5 wrong passwords/PINs/codes ⇒ 15 minutes. Plus Redis per-IP rate limits on sign-in endpoints (fail-open if Redis is down).
- Role changes / switching someone off revoke their sessions; their current access token still works for up to 15 minutes.
- Secrets: `AUTH_JWT_SECRET`, `AUTH_DATA_KEY` (production refuses dev values).

### D-015 · Guard activation in Phase 1, device keypair in Phase 3

**Decision.** Activation code = 8 digits, valid 72 h, one use; activating revokes the guard's old phone and its sessions. PIN login needs `tenantId + deviceId` saved on the phone at activation. Keypair binding and integrity checks are added in Phase 3.

### D-016 · ⚠️ Companies are created by the platform, not self-signup

**Decision.** The platform console creates a company (trial, default 14 days) and emails an OWNER invitation; the owner runs the wizard. **Why.** Sales-led launch market; avoids spam sign-ups. Self-signup can be added later.

### D-017 · Invitations

Links put the token in the URL fragment (`/invite#…`) so it never reaches server logs or Referer headers; valid 7 days, once. Only an OWNER can invite or change an OWNER; nobody can change their own role; the company always keeps one active owner.

### D-018 · Settings defaults and money in settings

`TenantSettings` (packages/shared) holds the wizard choices with the spec's recommended defaults. Money is minor units as digit strings, multipliers are basis points (10000 = 1.0×) — no floats. Payday default 28. The wizard's patrol interval floor is 20 min so the default early (5) + grace (10) stays valid.

### D-019 · Audit log pagination by id

UUID v7 ids are time-ordered, so pages use `id < cursor` with index `(tenant_id, id DESC)` (timestamps lose microseconds in JS and can skip rows).

### D-020 · Project location

Windows wiped the original folder under `INetCache` on 2026-12-02. The repo now lives at `C:\Users\USER\Projects\Security-MD`. Never keep it under a cache or OneDrive folder.

## Phase 2 (2026-12-04) — plan and the five choices below approved by the founder ("approved", 2026-12-04)

### D-021 · Merge order

`phase-1` is merged into `main` only after the local `pnpm test:integration` run passes on the dev PC (CI already passes). Phase 2 is built on `phase-2`, branched from `phase-1`.

### D-022 · Maps and address search

**Decision.** MapLibre GL in the admin app with OSM-based tiles. The style URL is `NEXT_PUBLIC_MAP_STYLE_URL` and defaults to OpenFreeMap's free "liberty" style. Address search sits behind the API `Geocoder` interface: `GEOCODER=nominatim` uses OpenStreetMap Nominatim, limited to 1 request a second with a generic User-Agent; `none` (the default) turns search off and people move the map by hand. Only the search text and the company country are sent, never names or ids. **Why.** No API key or per-request bill for the launch market; it can be swapped for a paid provider by changing env settings. **Review:** public Nominatim is not for heavy production use. Switch to a hosted geocoder before scale.

### D-023 · Badge number is required; imports update by badge

**Decision.** Every guard needs a badge number (unique per company, stored upper-case). A spreadsheet import updates the guard with the same badge instead of adding a second one. Phone is optional but must be unique when given. **Why.** Agencies already use badge numbers; re-importing a corrected file must never double people.

### D-024 · Overlaps are blocked; a "second shift" is back-to-back

**Decision.** One guard can never be on two shifts that overlap. Postgres enforces this (`EXCLUDE … USING gist` on `shift_assignments`), not just the app. A second (double) shift is one that starts exactly when the guard's other shift ends (or ends exactly when it starts). The company's `doubleShiftPolicy` (`not_allowed` / `needs_approval` / `allowed`) decides what happens. Too little rest (`minRestHours`) or too many hours in a day (`maxHoursPerDay`) are **warnings**: the admin is asked "Are you sure?" and can confirm. Guards claiming an open shift can't override warnings.

### D-025 · Rosters are made 4 weeks ahead

**Decision.** Saving a pattern makes its shifts for the next 28 days and puts its guards on them. A nightly worker job (01:15 UTC) tops every pattern up to 28 days ahead. A unique index on (pattern, start time) makes repeats harmless. Editing a pattern cancels its future shifts that no longer fit (reason `pattern_changed`). Shifts that already started are never changed.

### D-026 · Site scoping for supervisors and client viewers

**Decision.** SUPERVISOR and CLIENT_VIEWER see only sites listed for them in `user_site_scopes`. **No sites listed means they see nothing.** A supervisor sees a guard whose _main site_ (`users.home_site_id`) is theirs, or who has a shift at one of their sites within ±30 days. Other roles see everything in the company. Pay is never shown to supervisors (permission matrix §6).

### D-027 · File storage

**Decision.** Private S3-compatible storage (MinIO locally, S3 or Cloudflare R2 in production) through the API `Storage` interface. Requests are signed with `aws4fetch`, and pictures are shown only through short-lived signed links (1 hour). Every key starts `tenants/{tenantId}/`. If `S3_ENDPOINT` is not set, development uses an in-memory store and production uses `none` (uploads are refused in plain words and a warning is logged). This keeps a bare checkout and the env tests working. Logo: PNG, JPEG or WebP, ≤ 1 MB, with the first bytes checked.

### D-028 · Staff import runs in the worker

**Decision.** Upload → the API reads and checks every row and shows a preview (new, updated, problems). Nothing is saved yet. "Import" queues a BullMQ job (`imports` queue). The worker saves 200 rows per transaction, each row in its own savepoint, so one bad row never stops the rest and progress shows live. Salaries in the file are saved only if the uploader may set pay (`pay.write`); otherwise they are skipped and the preview says so. A salary row is added only when the amount changed, starting from the current pay period unless the file gives "Salary starts from". Up to 5,000 rows a file; CSV with `,` or `;`, or `.xlsx`.

### D-029 · Patrol settings inherit company → site → post

**Decision.** Sites and posts store only the fields they change (`patrolOverrides`, a partial object). The effective settings are worked out by one shared function (`resolvePatrolSettings`), which also reports where each value came from. Saving a site re-checks every post under it, so "early + grace < interval" still holds after inheritance.

## Phase 3 · Guard app core (approved by the founder 2026-12-04)

### D-030 · Clock-in checks are a STUB until Phase 4

**Decision.** The server checks every clock in/out/SOS and answers **accepted**, **flagged** (a person should check) or **rejected**, with reasons. **Refused outright** (high-certainty fraud): bad signature, phone not linked, phone unlinked, fake-GPS app (`MOCK_LOCATION`). **Flagged:** outside the boundary, weak GPS, no GPS, time not checkable, phone clock more than 2 min off, missing/mismatched selfie, face challenge not passed, no shift, far from shift time. Score = 100 minus a penalty per reason (stored, not yet shown). A rejected event is stored but never changes the shift. Honest guards are never locked out: "send anyway" exists on weak GPS. **Why.** Founder choice 3. Phase 4 (verification engine) adds the full scoring, integrity checks, the "Needs checking" queue and corrections; the reasons and table columns are already in place.

### D-031 · Face photos: kept 90 days by default, per company

**Decision.** `settings.attendance.selfieRetentionDays` (7–730, default 90), editable in Settings → Clock-ins. A worker job deletes older photos nightly at 02:45 UTC (cursor in `job_cursors`, so a crash resumes). The event row stays; the admin sees "Photo deleted". Guards agree to photos at activation (`users.photo_consent_at/version`, version 1). **Why.** Founder choice 2; data protection: keep personal biometrics no longer than needed.

### D-032 · Photos go straight from the phone to storage

**Decision.** The phone asks `POST /v1/me/selfies` for a 10-minute signed PUT link to a raw key, uploads the JPEG (≤ 300 KB, resized on the phone to 640 px), then sends the event with the photo's SHA-256. The server checks size, hash and that the photo id was never used before. The worker then stamps it (name, badge, time, site in a band; EXIF removed; re-encoded) to the final key and deletes the raw file. **Why.** The API never carries image bytes (cheap, scales); the hash ties the photo to the signed event, and the stamp makes a leaked photo useless as a "clean" picture.

### D-033 · Hardware key per install; events are signed

**Decision.** At activation the app makes an EC P-256 key in the Android Keystore (StrongBox if present) / iOS Secure Enclave; the private key never leaves the chip. The public key (SPKI) is stored on `devices`. Every event's payload JSON string is signed (ECDSA-SHA256, DER) and the server verifies the **exact bytes** received (no re-serialising). Activating again or "Unlink phone" replaces/revokes the key. **Why.** Stops copied tokens or a script on another phone from clocking in for a guard. Phase 4 adds Play Integrity / App Attest (STUB until then).

### D-034 · Offline time comes from the phone's boot timer

**Decision.** Each event carries the phone's boot id and "milliseconds since boot" (can't be changed by the user). On sync, the server works out the real time: same boot as now → server time minus the gap (`server` if sent within 30 s, else `monotonic_anchor`); a later boot → a stored anchor for that boot (`device_time_anchors`, saved on every sync); otherwise the GPS fix time (`gnss`); otherwise `unverified` (flagged). Times more than 60 s in the future or older than 14 days are not believed. **Why.** Airplane mode must work, and changing the phone's clock must not move a clock-in.

### D-035 · Offline PIN unlock

**Decision.** The PIN is checked by the server when online. A salted SHA-256 of the PIN is also kept in the phone's secure store, so the app opens without signal; 5 wrong tries lock it for 15 minutes. Unlocking offline only opens the app — sending still needs the hardware key, and the server still checks the session. **Why.** Guards often have no signal at the gate; a 4-digit PIN on its own is weak, so the real protection stays the hardware key plus server checks.

### D-036 · Help = home-site supervisor, then the office phone

**Decision.** The Help tab shows the supervisor of the guard's main site (call / WhatsApp). If there is none, it shows `settings.attendance.helpPhone`; if that is empty too, "No phone number is set yet. Ask your manager." **Why.** Founder choice 4.

### D-037 · Krio read-aloud falls back to English (STUB)

**Decision.** Phones have no Krio text-to-speech voice. When the app language is Krio, the read-aloud button speaks the English text. The Krio translations themselves are a **DRAFT** and need a native speaker's review before the pilot. Recorded Krio audio is a later option. **Why.** Founder choice 5.

### D-038 · Force update

**Decision.** Every guard call sends `x-app-version`. If it is older than `MIN_GUARD_APP_VERSION` (missing = 0.0.0), `/v1/me*` and `/v1/auth/guard*` answer 426 and the app shows only "Please update the app". `GET /v1/app/config` is public. Events already saved on the phone stay queued. **Why.** Spec §12.1; lets us retire a broken build quickly.

### D-039 · Guard app builds on EAS (cloud)

**Decision.** Development, pilot (APK) and production (AAB) profiles in `apps/guard/eas.json`. ARM-only, minified, with microphone and background location blocked in the manifest. The native module is a local Expo module (`apps/guard/modules/guard-device`, Kotlin + Swift). It has not been compiled on the dev PC (no Android SDK there); the first EAS build is its first compile. **Why.** Founder choice 1; no Android Studio needed.

## Phase 4 — verification engine

### D-040 · Phone safety check (Play Integrity) is lenient, and a STUB until Google is set up

**Decision.** At setup and then about once a day when online, the app asks the server for a one-time nonce (32 random bytes, valid 10 minutes, used once), asks Google Play Integrity for a token for it, and sends the token back. **Only the server judges:** it decodes the token with Google and checks the nonce, our package name, that the answer is under 10 minutes old, that the phone has the `MEETS_DEVICE_INTEGRITY` label, that Google recognises the app (or at least its package) and, if `GUARD_APP_CERT_SHA256` is set, our signing certificate. A Play licence is **not** required (pilot APKs are installed from a link). Result on `devices.attestation_status`: `passed` / `failed` / `unchecked`.

- **Failed** ⇒ every clock-in from that phone is **refused** (`INTEGRITY_FAILED`), like a fake-GPS app.
- **Could not check** (no Play services, iPhone, Google outage, quota, wrong server setup) is only **recorded** in `attestation_detail.couldNotCheck`; the status is not changed and nothing is flagged.
- Until the founder creates the Google Cloud project, `INTEGRITY_PROVIDER=none` (STUB): the app doesn't even ask Google, and every phone stays `unchecked`.
- iPhones: App Attest is not built (STUB); they report "unavailable".

**Known gap.** A modified app that simply never reports stays `unchecked` and is not refused. Closing it means refusing clock-ins from phones unchecked for N days — a later choice once real phones have shown how often Google can't answer. **Why.** Founder choice 1: honest guards on cheap phones must never be locked out by a Google hiccup.

### D-041 · Registered face photo

**Decision.** Right after setup the app asks the guard for one clear, straight-on photo (in-app camera, face check on the phone; "Later" is allowed and Home keeps reminding). It is uploaded like a clock-in selfie, then waits for a manager (anyone with `attendance.review` for the guard's sites) to say "It's them" or "Not right" (with a reason; the guard is asked to retake). Stored at `tenants/{t}/faces/{guard}/{photo}.jpg` (EXIF removed, 640 px). An approved photo replaces the old one (the old file is deleted). Kept while employed; **deleted 30 days after the guard leaves** (`deleted_at` or `employment_end`), by the nightly purge, with an audit row. In "Needs checking" the clock-in photo is shown beside it. Automatic face matching is not done in Phase 4 (`SELFIE_MISMATCH` exists for later). **Why.** Founder choice 2.

### D-042 · Who can check and who can fix times

**Decision.** `attendance.review` (approve / refuse a clock-in, approve a face photo): OWNER, ADMIN, OPS_MANAGER and SUPERVISOR — supervisors only at their own sites. `attendance.correct` ("Fix times": set or remove a clock-in or clock-out time): OWNER, ADMIN, OPS_MANAGER only. Refusing always needs a reason (≥ 3 characters); a fix always needs a reason (3–500). A fix must be within 12 hours of the shift and not in the future. A clock-in the server already refused for safety (bad signature, unlinked phone, fake GPS, failed safety check) can't be "approved" — the way to pay a guard who really worked is "Fix times", which leaves a named, reasoned trail. **Why.** Founder choice 3.

### D-043 · Raw clock-ins are never changed; one function makes the final times

**Decision.** Reviews (`attendance_reviews`) and fixes (`attendance_overrides`) are separate append-only tables (RLS, no UPDATE/DELETE for the app role, trigger blocks even the owner). `effectiveAttendance()` in `packages/shared/src/effective-attendance.ts` is the only place that turns events + reviews + fixes into final times: first counting clock-in, last counting clock-out after it; an event counts unless the server refused it or the latest review refused it; for fixes the newest per side wins. The API writes the result (status, minutes late / left early) onto the assignment after every new event, review or fix. Payroll (Phase 6) must read the same function. **Why.** Spec §9.8: one truth, full history, nothing lost.

### D-044 · Post QR codes now, NFC later

**Decision.** Printed checkpoint QR codes (`guardops:cp:v1:<random tag id>`) can prove the place: required at **Maximum** strictness (missing ⇒ flagged `QR_MISSING`), and offered on the weak-GPS screen at any level. The server looks the tag up (wrong site ⇒ `QR_WRONG_SITE`, unknown ⇒ `QR_INVALID`, both flagged). A valid code with weak or no GPS ⇒ flagged `QR_ONLY` (a person looks). A clock-in with a code **always** needs a face photo, because a code can be photographed and shared — the tag id is a bearer secret, so reprint codes if one leaks. NFC (including NTAG 424 DNA tamper-proof tags) is a STUB for later. **Why.** Founder choice 4.

### D-045 · Random checks: 5% of good clock-ins

**Decision.** `settings.attendance.reviewSamplePercent` (0–100, default 5; Settings → Clock-ins). Each accepted clock-in/out is sent to "Needs checking" with that chance (server-side random, stored as `attendance_events.sampled`). It stays accepted unless someone refuses it. **Why.** Spec §9.7: if only suspicious clock-ins are looked at, careful cheating is never seen.

### D-046 · Impossible travel: flag, don't refuse

**Decision.** For each located clock event the server finds the guard's nearest located, not-refused event within 12 hours (before or after — offline events arrive late). Distance minus both GPS accuracies, over the time between them, faster than `settings.verification.maxSpeedKmh` (50–1000, default 150 km/h) ⇒ flagged `IMPOSSIBLE_TRAVEL`. Under 60 seconds apart, only more than 2 km counts (GPS jumps). Not editable in the admin yet (API settings only). **Why.** Catches a shared login used at two sites; a refusal would punish GPS glitches.

### D-047 · Final decision rules in one place

**Decision.** `verdictFor(reasons)` in `packages/shared/src/attendance.ts`: any hard reason (`BAD_SIGNATURE`, `DEVICE_NOT_BOUND`, `DEVICE_REVOKED`, `MOCK_LOCATION`, `INTEGRITY_FAILED`) ⇒ refused; any other reason ⇒ flagged (counts for now, a person checks); none ⇒ accepted. Score = 100 minus a fixed penalty per reason (`REASON_PENALTY`). The cheating matrix in `apps/api/test/phase4.int.test.ts` pins each case. **Why.** One rule table the founder can read; tests stop silent drift.

## Phase 5 · Patrols (approved by the founder 2026-12-04; built 2026-12-05)

### D-050 · NFC tags deferred to Phase 9

**Decision.** Checkpoint mode uses the printed QR tags only (the same `guardops:cp:v1:<tag id>` codes as D-044). NFC (plain NTAG and tamper-proof NTAG 424 DNA) is not built. **Founder asked to be reminded about NFC at Phase 9.** **Why.** Founder choice: skip NFC for now; QR works on every phone with a camera and costs nothing to print.

### D-051 · Android only for now

**Decision.** The patrol screens, reminders and voice notes are built and tested for Android. iPhone builds (and App Attest) stay a STUB. **Why.** Founder choice; guards use cheap Android phones.

### D-052 · Which rounds count

**Decision.** Round k of a shift is due at start + k × interval (while before the shift end, max 128). It can be done from (due − early) until the next round opens (due + interval − early); on time until due + grace. Only rounds **due at or after the clock-in and at or before the clock-out** count (lateness and leaving early are already in pay). When a correction moves the clock times, the counted range and the counts (done / on time / late / missed) are recalculated; ticks outside the range stay in the history (greyed "doesn't count"). **Why.** Spec §10.2; never punish twice for the same lateness.

### D-053 · Patrol decision rules

**Decision.** `patrolVerdictFor(reasons)` in `packages/shared/src/attendance.ts`. **Refused** (not counted, kept as evidence): the clock-in hard reasons plus `OUTSIDE_BOUNDARY`, `POOR_ACCURACY`, `NO_LOCATION`, `NOT_ON_DUTY`, `OUTSIDE_SLOT`, `CHECKPOINTS_INCOMPLETE`, `PATROLS_OFF`. **Counted but flagged:** `TIME_UNVERIFIED`, `CLOCK_TAMPERED`, `LOW_MOVEMENT`. Unlike a clock-in, a patrol from outside the site is refused, not flagged: a patrol only means something if the guard was there. The phone shows "try again" on weak GPS instead of "send anyway". **Why.** Spec §10.4.

### D-054 · Checkpoint mode: one event, every tag, any order

**Decision.** The guard scans the post's tags, then sends one PATROL event listing every scan with its boot-clock time. Every tag on the post's route must be scanned inside that round's window; the order is not enforced. Weak or no GPS is fine (the tags prove the place), but a phone that reports being outside the site is still refused. A post with no tags falls back to tick mode. The phone can't tell tags apart (the codes are secret), so it only counts them. **Why.** One event = one atomic count; enforcing order would refuse honest guards who walk the route differently.

### D-055 · Patrol photos and voice notes

**Decision.** Company-wide switches in Settings → Patrols, **off by default**. Photo: back camera only, uploaded like a selfie, then the worker shrinks it to 1024 px and removes phone details (EXIF). Voice: up to 30 s, AAC `.m4a`, ≤ 600 KB, uploaded through `POST /v1/me/voice-notes`. Both are **deleted after 90 days** by the nightly worker job (the tick row stays). A broken or missing file never refuses the tick; it's just not attached. **Why.** Founder choice (photo + voice, off by default); storage cost and privacy.

### D-056 · Patrol ticks: hypertable, no compression, no continuous aggregate

**Decision.** `patrol_logs` is a Timescale hypertable (weekly chunks, append-only, RLS, kept 12 months). **Not compressed:** Timescale refuses compression on tables with row-level security, and tenant isolation comes first. **No continuous aggregate** either (they don't support RLS): reports read the one-row-per-shift `patrol_status` table, which already holds the counts. Revisit both in the Phase 10 load test. **Why.** Security over storage savings.

### D-057 · Missed-patrol detection

**Decision.** A Redis sorted set (`guardops:patrol:due`): member = company + shift, score = when the shift's current round becomes missed. The worker sweeps every minute, looks only at overdue members (8 in parallel, keeps going up to 45 s), marks closed un-ticked rounds missed and schedules the next look. Ticks never touch the set. The API's "watch" jobs only bring a look forward (`ZADD LT`). The set is rebuilt from the database when the worker starts. **One alert per missed streak** (≥ the company's "alert after" count, high priority); a new tick ends the streak, but an old offline tick for an earlier round does not. An offline tick arriving after its round was marked missed is still counted and the missed mark is removed. The push itself is a STUB log until Phase 7; the alert is stored and shown in the admin. **Why.** Spec §10.5: the work grows with overdue patrols, not with the number of guards.

### D-058 · Double taps

**Decision.** One atomic UPDATE per tick sets the round's bit only if it is still 0. A second tick in the same round answers "duplicate" and is not stored (anything attached to it is dropped); the phone's button is already disabled after a tick. The same event sent twice is also "duplicate". **Why.** Counting must be exact under retries and races (the simulator races double taps on purpose).

### D-059 · Who sees patrols

**Decision.** Patrol pages and alerts need `live.view` (owners, admins, ops managers, supervisors — supervisors only their sites). The spreadsheet export also needs `reports.read`. Marking an alert handled needs `alerts.manage` (audit-logged). Payroll staff don't see patrols. **Why.** Same circle as the live view; payroll has no need.

### D-060 · The 1,000-guard simulator is a test for now

**Decision.** `tools/simulator` plans a seeded shift of patrols for N guards (on time, late, skipping, offline, double-tapping, wandering outside, arriving late) with its own answer key. `apps/api/test/phase5-simulator.int.test.ts` plays 1,000 guards into the real patrol engine and checks every guard's counts (first run: 17,197 ticks, 103 sweeps, slowest sweep 7.8 s, ~3 minutes). The live demo mode against a running API is still a STUB for Phase 6. **Why.** Spec §18 "done when", without waiting for Phase 6's live simulator.

## Phase 6 · Live tracking (approved by the founder 2026-12-06; built 2026-12-06)

### D-061 · Shift tracking is a foreground service, never "Allow all the time"

**Decision.** The guard app tracks with an Android foreground service (expo-location + expo-task-manager) that shows a "Sharing your location" notification for the whole shift. It asks only for "while using the app" location; `ACCESS_BACKGROUND_LOCATION` stays blocked in `app.config.ts`. Android only lets such a service start while the app is on screen, so the Home screen starts it after clock-in. The task is registered in a custom entry file (`apps/guard/index.ts`) before the router loads, so Android can restart it with the app closed. **Why.** Spec §9.7 and §12.1: tracking only during shifts, visibly; Google Play rarely grants background location, and guards trust a visible notice more.

### D-062 · Adaptive sampling on the phone

**Decision.** The OS gives a fix about every 30 s (high accuracy). The phone keeps a fix only if the guard moved at least max(15 m, the fix's accuracy) since the last kept point, or 2½ minutes passed (heartbeat), or the fix crosses the site boundary. Kept points wait in SQLite (≤ 5,000 rows, ≤ 3 days) and go up in signed batches of ≤ 100 points from one switch-on. Each point carries the phone's monotonic time; the server dates it (`pingTime`). **Why.** Battery (target ≤ 15 % per 12-hour shift, still to be measured on a real phone) and data cost, without losing the moments that matter.

### D-063 · Location points: hypertable, 90 days, no compression

**Decision.** `location_pings` is a Timescale hypertable (daily chunks, append-only, RLS), dropped after **90 days** by a retention policy. Not compressed, for the same reason as D-056 (Timescale refuses compression with row-level security). **Why.** Spec §15 retention; tenant isolation over storage savings. Revisit in the Phase 10 load test.

### D-064 · Zone and tracking events are kept apart from signed events

**Decision.** Left site / came back / tracking lost / resumed / presence-check missed are written by the server into `presence_events`, not `attendance_events` (whose rows are signed by the phone and are evidence). One row per shift in `shift_presence` holds the live picture (zone, last point, last seen, counts). **Why.** Never mix server conclusions with signed phone evidence.

### D-065 · Ingestion: API checks, Redis Stream, worker stores

**Decision.** `POST /v1/me/pings` checks the signature, device and open shift, dates the points and drops a duplicate batch (`SET NX` on the batch id), then `XADD`s one entry to `guardops:pings` and answers at once. The worker reads the stream as consumer group `ingest` (100 entries per read), stores the points, moves each shift's picture with **one bulk UPDATE per read** (`jsonb_to_recordset`), raises / closes alerts, then `XACK` + `XDEL`. Entries left unacknowledged for 60 s are reclaimed (`XAUTOCLAIM`); after 5 tries an entry goes to `guardops:pings:dead` for a person to look at. Re-delivery is harmless (points are unique per batch + sequence). **Why.** The phone gets a fast answer; bursts are absorbed; one slow database moment never loses points. Measured: 1,000 guards bursting at 50× the real rate → p95 1.5 s from upload to the map.

### D-066 · Random presence checks (built, off by default)

**Decision.** Settings → Shift rules → Tracking: "Are you there?" checks, **off by default**; when on, 2 per shift at random times (1–6), answered within 3 minutes (2–10). The phone learns of a check in the reply to its next upload and shows a notification; the guard answers with a selfie (never a QR) through the clock-in flow (`PRESENCE_CHECK` event). No answer in time → a "presence check missed" alert. **Why.** Founder default; spec §9.7 lists them as optional.

### D-067 · Live map pushes

**Decision.** The worker keeps each company's latest positions in a Redis hash (`guardops:live:{company}`, merged by a Lua script so a zone-only change keeps the position) and pushes changes over Socket.IO through the Redis emitter. Rooms: one per company, one per site (supervisors join only their sites). Who may connect: a signed-in agency person with `live.view`, by the access cookie, from an allowed web origin (Origin is checked, so other websites can't use the browser's cookie); the connection closes when the access token expires and the browser refreshes and reconnects. Position-only updates are throttled to **one per guard per 5 s**; status changes and alerts go out at once. The page loads a snapshot first and re-syncs on reconnect or an unknown shift. **Why.** Spec §12.2 and the < 5 s target, with tenant isolation on the socket as well as the API.

### D-068 · Left site and tracking lost

**Decision.** A point is inside (within the boundary + buffer), outside (clearly beyond it, counting the GPS error), or unsure (weak GPS or a fake location) — unsure points never change the state. Outside → after the company's grace time (`leaveSiteGraceMinutes`, default 5) with no return → **left site** (red, high priority). Back inside closes the alert. No points for `trackingLostMinutes` (default 10) → **tracking lost** (amber, kept separate from left site). A 30-second worker sweep, driven by a Redis sorted set of the next due moment per shift (`guardops:presence:due`, rebuilt at start), ends grace times and spots silence. Pushes to the supervisor's phone are a STUB until Phase 7. **Why.** Spec §9.7: don't punish weak GPS; "phone died" is not "walked away".

### D-069 · Phase 6 defaults (founder)

**Decision.** Phones upload every **2 minutes** (60–300 s setting) and **at once** on leaving or returning to the site. The guard's phone warns "You are outside your site" during the grace time (setting, on by default). A **Today** page (everyone booked today, with status) ships in Phase 6. **Why.** Founder approval of the plan's defaults, 2026-12-06.

### D-070 · Recording stops with the shift

**Decision.** The phone records only while clocked in, and stops on its own **1 hour after the shift's end** even without a clock-out. When the server answers "stopped" (clocked out, shift over, tracking switched off) the phone stops and deletes that shift's unsent points. The server also refuses points dated outside the shift. **Why.** Privacy (spec §9.7, PRIVACY.md): no location outside work.

### D-071 · `RATE_LIMITS=off` for the simulator

**Decision.** A development-only switch turns off the sign-in rate limits (PIN sign-in is 30 per minute per address) so one computer can sign in hundreds of simulated phones. The API refuses to start with it in production and logs a warning when it is off. **Why.** `pnpm simulate live` needs it; the production safety stays.

### D-072 · Demo seed

**Decision.** `pnpm db:seed` writes the demo company with raw SQL through the platform connection: ~1,000 guards (one shared demo PIN), 150 sites around Freetown, 10 clients, salaries in leones, a week of past rosters with outcomes and a week ahead. Each guard gets a demo phone key; the private keys go to the git-ignored `.sim/` folder for the simulator. It refuses to run twice for the same company or in production. **STUB:** no clock-in / location history (that needs signed phone events) and no closed pay period (Phase 8). **Why.** Spec §13, without faking signed evidence.

### D-073 · Simulator live mode

**Decision.** `pnpm simulate live` runs simulated phones against a running API in real time: PIN sign-in, today's shift, signed clock-in inside the site, a random walk, signed batches with the app's own keep-point rule. Scripted: ~5 % walk out of the site (and come back after 15 minutes), ~2 % go silent, one presses SOS; `--clock-out` clocks everyone out on stop. Covered end to end by `apps/api/test/simulator-live.int.test.ts`; the 1,000-guard latency check is `live-pipeline.int.test.ts`. k6 load tests stay a STUB (Phase 10). **Why.** Spec §13 and §18 "done when".

## Phase 7 · Alerts, escalations, notifications (approved 2026-12-06)

### D-074 · One alert engine, ladders per kind

**Decision.** Every problem is one row in `alerts` (`open` → `acknowledged` → `resolved`) with a ladder: steps of "after N minutes, tell these groups" (the guard, the site's supervisors, operations managers, owners), up to 5 steps, optionally repeating (SOS and missed safety checks: every 5 min, 3 times, until someone acknowledges). A raised alert gets `next_step_at = now`; a worker tick every 60 s (one worker at a time, Redis lock `guardops:alerts:tick-lock`) does at most one step per alert per tick. "I'm on it" (acknowledge) stops the ladder; resolve closes it with an optional note; a guard who clocks in, comes back or answers closes their own alert automatically. The same tick also finds late / absent guards (nobody clocked in `lateAfterMinutes` / `absentAfterMinutes` after the start), missed safety checks and open-shift checks. The loop lives in `@guardops/db` (`runSchedulerTick`) so the worker and the simulator run the same code. Kinds: late, absent, sos, wellness_missed, left_site, tracking_lost, presence_missed, patrol_missed, patrol_issue, fake_gps. **Why.** Spec §14; one place that decides who is told, testable without a worker.

### D-075 · Default ladders (editable in Settings → Alerts)

**Decision.** Late: guard at once, supervisor +10 min, ops manager and owner +30. Absent: supervisor + ops at once. SOS and safety check missed: supervisor + ops at once, repeat every 5 min ×3. Left site: supervisor, ops +15. Tracking lost: supervisor, ops +30. Missed patrols: supervisor, ops +30. Patrol problem / presence missed: supervisor. Fake location: supervisor + ops. Low-priority patrol problems only show on the website unless the company turns them on. **Why.** The approved plan.

### D-076 · Exactly once, and after the commit

**Decision.** Moving an alert to its next step and writing its messages (`notifications_log`, one row per alert × step × person × channel, unique key `a:{alert}:{step}:{user}:{channel}`) happen in **one database transaction**; sending happens only after it commits. A crash before the commit repeats the step safely; a crash after it leaves rows `queued`, which the next tick resends after 2 minutes. Several alerts for the same person and channel in one tick become **one digest message**. Delivery states only move forward (queued → sent → delivered → read, or failed / skipped). Proven by the simulator test: late, absent, missed patrol and SOS ladders each fire exactly once, also across a worker crash and restart. **Why.** Never spam a supervisor, never lose an SOS.

### D-077 · Channels and the order to try

**Decision.** Guards get phone push (Expo → Firebase). Staff choose their own order of WhatsApp → SMS → email (default in that order) on "My alerts"; email is always the last resort; free browser alerts (Web Push) are added on top when the person turned them on. If a send fails, the next channel in the person's order is tried (up to 4 hops). A `console` provider (prints in the worker log) counts as "set up" in development and tests only — in production it counts as not set up, so real messages never vanish into a log. WhatsApp needs the person's phone **and** their explicit "yes" (date kept; reset when the phone number changes). **Why.** Founder choice; WhatsApp is what supervisors read in Sierra Leone; consent rules for WhatsApp.

### D-078 · Message allowance: 1,000 a month, SOS always sends

**Decision.** WhatsApp and SMS (they cost money) count against the company's monthly allowance, default **1,000** (`tenants.message_quota_monthly`). At 80 % the owners get one email (and another at 100 %); from 100 % alerts go by email, push and the website only — except SOS and missed safety checks, which always send. The platform console changes a company's allowance (reason required, written to both audit logs); Settings → Alerts shows the month's use. **Why.** Founder choice (approved plan).

### D-079 · SMS company: decided later (updated by D-120: two companies built)

**Decision.** `SMS_PROVIDER=console` is the only option for now. In production SMS therefore counts as "not set up" and is skipped (the next channel is used). Picking an SMS company (e.g. a local aggregator or Africa's Talking) is a **founder to-do**; the sender interface is ready for it. **Why.** Founder chose "decide later".

### D-080 · WhatsApp Cloud API

**Decision.** Messages use one approved template, `guardops_alert`, with two body variables ({{1}} title, {{2}} message), language `fr` for French users and `en` otherwise (Krio users get English). Meta's delivery reports come to `POST /v1/webhooks/whatsapp`, checked with `X-Hub-Signature-256` over the raw body (the API keeps the raw bytes for `/v1/webhooks/` only, 1 MB cap); unsigned or wrongly signed reports are refused. Which company a report belongs to is found through Redis (`guardops:wa:{message id}`, 7 days). A "failed" report sends the message again on the person's next channel. **Why.** Official API (no unofficial WhatsApp tools); tenant isolation for a public webhook.

### D-081 · Free browser alerts

**Decision.** Web Push with VAPID keys (`npx web-push generate-vapid-keys`); the admin website registers `/sw.js`, which shows the notification and opens the right page on click (emergencies stay on screen). Subscriptions the browser company says are gone (404 / 410) are deleted. Without VAPID keys browser alerts are simply off. **Why.** Founder choice: free, no phone number needed.

### D-082 · SOS

**Decision.** An SOS raises the alert **immediately** (the API queues it straight away, not on the next tick). A second press within 15 minutes joins the open SOS (the timeline says "pressed again"). When someone presses "I'm on it", the guard's phone gets a push and Home shows **"Help is coming — {name} saw your SOS"**; until then "Waiting for an answer". With no signal the SOS waits in the phone's queue, and the guard can tap "Also send a text message": the phone's messages app opens with the supervisor's and company's numbers (kept on the phone from Help), the words and a map link — the guard only presses Send. No new app permission or library is needed (`sms:` link). **Why.** Spec §12.1; the approved plan.

### D-083 · "Are you safe?" checks (built, off by default)

**Decision.** Settings → Alerts: off by default; when on, every 60 min (30–240) counted from the last answer or the clock-in, answered within 5 min (2–15). The phone sets a loud local alarm (works with no signal) and shows a giant "I'M SAFE" button on Home, which sends a `WELLNESS_ACK` event through the queue. No answer in time → a `wellness_missed` emergency alert (repeats like an SOS). **Why.** Spec §12.1 lists them as optional; founder default "off".

### D-084 · "Send a replacement"

**Decision.** For a late or absent guard, the Alerts page lists guards who can take the rest of the shift: never anyone blocked by a conflict, too little rest (`SHORT_REST`) or too many hours (`TOO_MANY_HOURS`); a second shift that needs approval is shown with a warning. Ranked nearest first (home site to this site), then fewest hours this week. Sending books the new guard from now (or the start, if later), marks the old booking "replaced", closes the alert ("replaced") and pushes the new guard. Needs `alerts.manage` **and** `schedule.write` — so by default supervisors can see and acknowledge alerts but not replace (an owner can give them `schedule.write`). **Why.** Spec §12.2; the schedule's own rules still apply.

### D-085 · Where alerts show

**Decision.** A new **Alerts** page (menu badge with the number of active alerts; emergencies first and flashing) is the home of every alert: acknowledge, timeline, messages sent and their delivery, resolve with a note, send a replacement; live updates through the existing socket (`live:alerts`). The Patrols page keeps a small "Alerts" tab with patrol alerts only, linking to the Alerts page. Home gains an **Absent** card and a real set-up checklist (`GET /v1/company/setup`); schedule cells show each booking's patrol % so far and "Absent". **Why.** The approved plan; supervisors who already use the Patrols tab keep it.

## Phase 8 · Pay, payslips, reports, client portal (approved by the founder 2026-12-06; built 2026-12-06)

### D-086 · The founder's four choices

**Decision.** (1) **Leave is marked by the office** (no guard leave requests yet). (2) **Payslips are in the guard app and as a PDF** the office can download and print. (3) **Payout is a simple spreadsheet** (CSV or Excel) whose columns the company picks; the exact bank / Orange Money / Afrimoney bulk format waits for a real sample file. (4) **The client portal shows guard names and clock-in photos by default**; the company can switch either off. **Why.** Founder answers to the Phase 8 plan ("approved", 2026-12-06).

### D-087 · Rounding and part months

**Decision.** `payroll.calculatePay` works in bigint minor units only. Every pay line is rounded **half-up to the currency's minor unit on its own**; totals are exact sums of the rounded lines, so a payslip always adds up. Salary and allowances are pro-rated by **calendar days employed at each salary** (a mid-month raise or start/end date splits the month). The daily wage uses the company's method (Settings → Pay rules); a month with no regular shifts (e.g. only extra shifts) falls back to the fixed-days divisor. Public-holiday work pays the holiday multiplier on top; an extra shift not worked costs nothing. The deduction cap (`maxDeductionPercent`) adds a positive **CAP** line so that no more than that share of gross is taken off. **Why.** Spec §11.3; exact, explainable numbers.

### D-088 · Leave

**Decision.** The office marks leave per person (annual, sick, family, unpaid, other). **Unpaid leave is always unpaid**; the other kinds are paid unless the office unticks "paid". Leave cannot overlap the same person's other leave. Booked shifts on those days become **on leave** (shifts already worked are not touched); cancelling the leave puts them back to booked. Leave in a closed month becomes a correction next month (D-090). **Why.** Founder choice (D-086); guard leave requests come later.

### D-089 · Running totals, how shifts count, closing a month

**Decision.** Database triggers mark a guard's month in **`pay_dirty`** whenever something that changes pay changes (bookings, attendance results, leave, holidays, salary, adjustments, waivers, pay rules). The worker drains it every 15 s (500 months per tick) into **`pay_running_totals`** using `computeGuardMonths` — the same function the month close uses, so the two always agree for the same data. How a booking counts: completed → worked; on duty / late → worked once its end has passed; no-show → absent; on leave → paid or unpaid leave; scheduled / confirmed → **not final yet** (left out, the month shows "Estimate"); replaced / cancelled → not counted. A month can be closed **from its payday** (day clamped to the month's last day). Closing shows a preview with the reconciliation against the running totals (match / differ / missing / still updating), needs the "I have checked the totals" tick, then — under an advisory lock — writes payslips (with a snapshot of the rules and staff details) and append-only payroll lines, and **locks** the month. People with no salary get no payslip and are listed. **Why.** Spec §11.4.

### D-090 · Changes to a closed month become corrections

**Decision.** A locked month never changes. When something in it changes, the worker recomputes it **with the payslip's own rules snapshot**; the difference (fresh − paid − corrections already placed) becomes **one** automatic "Correction" adjustment in the **first open month after it** (unique per guard and source month; updated if it changes again, cancelled when the difference goes back to 0). **Why.** Spec §11.4: payslips are final; fixes are visible as their own line.

### D-091 · Adjustments and waivers

**Decision.** The office adds advances, loans, uniform, other deductions, bonuses and one-off allowances, typed in money (decimal text → bigint), optionally spread over up to 24 monthly instalments, never starting in a closed month; cancelling needs a reason. Automatic deductions (absent, late, left early, missed patrols) can be **waived per shift and rule, once, with a reason**: the line stays on the payslip at 0 with the reason and the original amount. Every change is in the activity log. **Why.** Spec §11.3; nothing disappears silently.

### D-092 · Exports and the payout sheet

**Decision.** Payroll and payout downloads (CSV and Excel) exist **only for closed months**, from the payslips. CSV files start with a byte-order mark (Excel opens them correctly) and cells that could be read as formulas are prefixed with `'`. The payout sheet's columns, order and amount style (`2897.92` or `289792`) are set in Settings → Client portal → Payout sheet. Payout details (mobile money / bank / cash, provider, account) are pay data: only Owner, Admin and Payroll see them; a guard sees the method and provider but not the account number. **STUB:** the exact bank / Orange Money / Afrimoney bulk-upload format is not built until the founder sends a sample file. **Why.** D-086; formula-injection safety.

### D-093 · Client portal, client contacts and photo consent v2

**Decision.** A client contact is a `CLIENT_VIEWER` linked to one client (`users.client_id`, picked when inviting); they see **every site of that client** (plus any sites given by hand) and nothing else: who is on duty now (name and clock-in photo unless switched off), today's numbers, the last 14 days, issues in plain words (late, absent, SOS, left the site, patrol missed / issue, wellness missed — no internal steps, no live locations, never pay), and yesterday's report PDF. Photo links are signed and expire after 10 minutes, and only photos still inside the company's keep-photos period are shown. **Photo consent v2:** the face-photo text now says the client may see the clock-in photo (`PHOTO_CONSENT_VERSION = 2`). Guards who agreed to v1 see a "Read and agree" card on Home; **until they agree, clients never see their photo** (enforced by the API). The admin website sends client contacts straight to `/portal`. **Why.** Spec §12.3; D-086; privacy.

### D-094 · PDFs

**Decision.** Payslips and the daily client report are made on the server with **pdfkit, Helvetica, in English** for now (French / Krio PDFs later). Money in PDFs is formatted from bigint minor units. The office downloads any payslip; a guard can download only their own (`/v1/me/payslips/:id/pdf`), though the app shows the payslip on screen instead (no new app library). **Why.** Simple, small, no font files to ship.

### D-095 · Daily client report email

**Decision.** Every morning at **07:00 company time** (Settings → Client portal: on/off and the hour, 05–11) the worker emails each client contact with an email address a PDF of **yesterday** at their client's sites: shifts booked and attended, late, absent, patrol % and issues. Names follow the portal setting ("Guard 1, Guard 2…" when hidden); **photos are never in the PDF**. Each contact gets it at most once per day (`notifications_log` key `daily_report:{user}:{date}`, address stored masked). Without SMTP settings the worker only logs it. Not built: a per-contact "stop these emails" switch (the footer says to ask the security company). **Why.** Spec §12.3.

### D-096 · My Pay in the guard app

**Decision.** The My Pay tab (replacing the Phase 1 STUB) shows the month's take-home in big numbers ("So far this month" + "Not final yet" while open; "You get" + "Final" once closed), salary / added / taken off, days worked, absent and minutes late, the reasons line by line (waived lines say "Forgiven: reason"), past payslips (tap to open that month), and **"Ask about my pay"** (up to 5 questions a day; the Pay page lists open questions and the office answers; the answer shows in the app). 🔊 reads the take-home first, then the rest (Krio in the English voice, D-033). The last copy of each month stays on the phone for use without network. **Why.** Spec §11.5; low-literacy design.

### D-097 · Reports

**Decision.** Money & reports → Reports: attendance for any dates up to a year, grouped by site, client or guard — shifts, worked, absent, on leave, late shifts and minutes, hours worked, patrol % — on screen, CSV or Excel. Needs `reports.read` (Owner, Admin, Supervisor, Payroll); supervisors see only their sites. Each download is in the activity log. Menu items for Pay and Reports are hidden from people without access. **Why.** Spec §12.2.

## Phase 9 · SaaS business layer (approved by the founder 2026-12-07; built 2026-12-08)

Founder choices: NFC postponed again; invoices in each company's own currency; billing on the average of daily active guards; due and grace days set per company by the platform (default 14 + 7); an unpaid pause keeps guards working.

### D-098 · Plans, features and limits

**Decision.** A `plans` table (platform-wide, companies may read it): code, name, trial or paid, **a price per active guard per month for each currency** (`{"SLE": "5000"}`, minor units), features (client portal, WhatsApp, SMS, patrol photos, patrol voice notes, face match — face match stays off, Phase 4) and limits (guard limit or none, WhatsApp/SMS a month, longest photo keep). Starting plans: **Trial** (free, 50 guards, 200 messages), **Standard** (SLE 50.00, 500 guards, 1,000 messages) and **Premium** (SLE 80.00, no guard limit, 5,000 messages, photos up to a year) — the prices are placeholders the founder changes in Console → Plans. One company can get **exceptions** (`tenants.plan_overrides`, e.g. a bigger guard limit), each with a reason, written to both audit logs. A company's message allowance follows its plan (or its exception). Plans are archived, never deleted. **Why.** Spec §12.4 "plans with feature flags and limits".

### D-099 · Usage: the average of daily active guards

**Decision.** The worker's meter (hourly) writes one `usage_daily` row per company per **finished** day (company time): **active guards** (guards with a shift that day that wasn't cancelled, replaced or on leave — the billing basis, founder choice), guard accounts, sites, file storage (newest day only), WhatsApp/SMS sent, last activity, status and plan. It catches up to 7 missed days and never rewrites a day. Days on a trial plan or while archived are not billable. A month's charge = price × (sum of active guards over the days) ÷ days in the month, rounded half-up in minor units. **Why.** Fair to companies whose numbers change during the month; one simple number they can check every day (Settings → Plan & billing).

### D-100 · Invoices: drafted by the worker, checked and sent by the platform

**Decision.** After a month ends the worker drafts each company's invoice (from the 1st once the last day is measured, or from the 3rd), **in the company's own currency** with one line per plan used that month, refreshed until it is sent. The platform checks it, adds lines by hand (discounts, set-up fees — kept when the draft is refreshed) and **sends** it: it gets the next number `INV-YYYY-NNNNNN` (one global sequence), a due date from that company's terms (**default 14 days, then 7 extra days**, set per company in the console), and a PDF emailed to the owners. If the plan has **no price in that currency** the draft says so (`no_price`) and cannot be sent. Sent invoices never change: they are paid (bank / mobile money / cash, recorded by hand, part payments allowed, never more than owed) or cancelled with a reason (not once anything is paid). Payments go through a `BillingProvider`; today only the **manual** one exists. **STUB:** online payment (card, mobile-money checkout, payment links). **Why.** Spec §12.4 "manual invoicing and payments behind a BillingProvider".

### D-101 · Late payment and the unpaid pause

**Decision.** An hourly worker step moves only automatic states: an invoice unpaid after its due date, or a trial that ended while still on the trial plan → **payment late** (`past_due`, owners emailed with the pause date); still so after the company's extra days → **paused for non-payment** (`suspended` + `suspended_for = 'nonpayment'`). In an unpaid pause the **office is read-only but guards keep working** (sign in, clock in, patrol, SOS — founder choice: safety first). A pause made by hand in the console (`manual`) still blocks guards and is never changed automatically. Paying in full makes the company **active at once** (no waiting for the hourly step). Every change is written to the company's audit log as "system / billing" and each email goes out once (`notifications_log` keys). **Why.** Spec §12.4 "past_due → grace period → suspended", with the founder's guard-safety choice.

### D-102 · Trials

**Decision.** New companies start on the **Trial** plan (the console's trial days, default 14). Owners get reminders 7 days and 1 day before the end. Moving the company to a paid plan in the console makes it active. A trial that ends on the trial plan follows D-101 (payment late, then the unpaid pause). **Why.** Spec §12.4 "create a tenant on a trial, convert it to paid".

### D-103 · Support view ("view as company")

**Decision.** From a company's billing page the platform can open a **read-only** view of the company as its first owner, for 5–60 minutes (default 30), with a reason of at least 10 letters. The console gets a one-time link (`/support-view#code`; the code is in the fragment, so it never reaches server logs, works once and only for 2 minutes; only its hash is stored). The view is a short access cookie with no refresh: **every request in it is written to the platform audit log (refused ones marked `refused`)**, any change is refused ("Support view is read-only"), the company sees a banner with who is looking, why, until when and an **End** button, the owners get an email, and it is in the company's own audit log. The console can end it early. **Why.** Spec §12.4 "impersonation", with tenant trust: visible, recorded, cannot change anything.

### D-104 · Platform health

**Decision.** Console → Health shows the last hour minute by minute: API requests and server errors (Redis counters per minute, kept 3 hours), location points stored, the location queue (waiting and stuck), background job queues, WhatsApp/SMS sent this month with the top companies, and failed messages in 24 hours. It refreshes every 30 s; if Redis is down the database half still shows. **Why.** Spec §12.4 "platform health"; the founder needs one page to see trouble.

### D-105 · What the plan switches off

**Decision.** Checked by the API, refused with "This is not included in your plan" plus plain words: **adding guards** past the guard limit (one by one, quick add, import — the import stops at the limit and says why — and switching a guard back on or restoring one); inviting **client contacts** and opening the client portal (and the morning client report) without the client portal; turning **patrol photos / voice notes** on; keeping photos longer than the plan allows; **WhatsApp / SMS** without those features (alerts fall back to push and email). A smaller plan never deletes anything: guards above the limit keep working, settings already on stay on; only new additions are refused. **Why.** Spec §12.4; never break a company's live operation because of a plan change.

### D-106 · Background schedule

**Decision.** Worker queue `billing`: usage at minute 5 of every hour, drafts daily at 02:30 UTC, late payment at minute 20 of every hour (one copy at a time; BullMQ job schedulers). Each reads company ids across companies with the platform role, written to the platform audit log once a day. Emails are queued inside the database change and sent after it commits. **Why.** Same pattern as Phases 7–8 (exactly once, crash safe).

### D-107 · Tests with big companies use the Premium plan

**Decision.** Integration tests that create more than 50 guards (the 1,000-guard import, the 1,000-guard live pipeline) put their company on Premium first (`newCompany(…, { plan: "premium" })`), as a real company that size would be. The assertions are unchanged. **Why.** The trial guard limit (D-098) is real; the tests describe a large paying customer.

## Phase 10 · Hardening, usability & scale proof (founder: "continue working on phase 9 and 10", 2026-12-08)

The founder asked to go straight on from Phase 9, to leave online payments until just before going live, and for a list of everything to pay for before launch at the end. The open choices below use the simplest option that meets the spec; the ones marked **founder** are worth a look.

### D-108 · Phase 10 scope

**Decision.** Phase 10 builds: k6 load tests and their results (`docs/LOAD_TEST.md`), query fixes found by them, a security review (`docs/SECURITY.md`) with its fixes, the production Docker set-up and RUNBOOK §4, nightly backups with a restore drill (scripts + an automated drill in CI), the optional hash chain (D-116), a complete `docs/PRIVACY.md` with the data-rights feature it promises (D-119), and the script for the final usability round. **Not built:** online payment (stays a STUB, founder), error-tracking exporters (D-109). The usability round needs real people: it is prepared for the founder (`docs/UX_TEST.md`), not run. **Why.** SPEC §18 Phase 10; the founder's instructions.

### D-109 · Error tracking: Sentry-compatible, no SDK; logs + Health page + an uptime monitor

**Update (2026-12-08, "finish the engineering").** Error tracking is now built without an SDK: `packages/shared/src/error-report.ts` sends each error that the API or the worker **logs at level error** (a pino hook, so every service and job is covered without wiring each one) to a Sentry or GlitchTip project as one HTTP "envelope" request, when `SENTRY_DSN` is set. It sends the error type, message, stack, service, request id and company id — never request bodies, headers, cookies or names — at most 30 errors a minute per service, and never blocks or breaks the request. Start-up crashes are sent before the process exits. Why no SDK: the official one patches Node internals and adds many packages; this is ~200 lines with tests. Traces (OpenTelemetry) stay a STUB.

**Original decision.** OpenTelemetry / Sentry exporters are not wired (`apps/api/src/telemetry.ts` still prints a STUB warning if their settings are present). For the pilot: JSON logs with request and company ids (`docker compose logs`, rotated), the platform console **Health** page (Phase 9), and a free outside **uptime monitor** on `/ready` (RUNBOOK §4.5). **Why.** Each tool is another account and (past the free tier) another bill; one server and a few companies don't need traces yet. Wire Sentry (its free tier is enough to start) when there are several servers or the first hard-to-find error. **Revisit:** before many companies.

### D-110 · Only the configured proxies are trusted for the client address

**Decision.** `TRUST_PROXY_HOPS` (default 1 = Caddy) replaces "trust every proxy". The client address used for rate limits and the activity log is read that many hops from the right of `X-Forwarded-For`. **Why.** With "trust every proxy", anyone could send a fake `X-Forwarded-For` and get a fresh sign-in allowance on every request, defeating the per-address lockouts (security review). 0 = the API faces the internet directly.

### D-111 · Backups: nightly dump, off the server, drilled

**Decision.** `infra/backup/backup.sh` (cron 02:00): `pg_dump -Fc` of the whole database inside the postgres container, its SHA-256, a copy to an outside bucket with rclone (`BACKUP_REMOTE`), 14 days kept on the server (35 in the bucket, set on the bucket). `restore.sh` restores into a **separate** database by default (Timescale pre/post restore steps) and prints row counts; replacing production needs typing REPLACE. The same commands run in CI on every build (`backup-restore.int.test.ts`: every table's rows, hypertables and RLS identical after the restore). Files are protected by the bucket provider's versioning. **Why.** A daily dump is enough for a pilot (at most a day lost; phones resend their unsent events). Point-in-time recovery (WAL archiving) or a managed database comes with scale. **Revisit:** when a lost day would hurt (many companies).

### D-112 · Production: one server, Docker Compose, Caddy, files in a bucket

**Decision.** `infra/docker/docker-compose.prod.yml`: Caddy (automatic HTTPS for `app.` and `api.` addresses), the admin website (Next.js standalone), the API, the worker, a one-shot `migrate` service (runs as `guardops_migrator`, so the API never has schema rights), Postgres (Timescale + PostGIS) and Redis (password, no eviction), none of the last two reachable from outside. One multi-stage `Dockerfile` builds all three images, runs them as the unprivileged `node` user and bakes in no secrets. Photos and PDFs go to an S3-compatible bucket outside the server. CI builds the images and starts the stack on every push. The first platform admin is made with `node dist/platform-bootstrap.js` inside the API image. **Why.** Cheapest set-up that a non-specialist can run (RUNBOOK §4); the API and worker are stateless, so the scale path (managed Postgres + Redis, several API/worker copies behind a load balancer) needs no code change.

### D-113 · Load test: k6 on one PC, at the SPEC §3 rates

**Decision.** `infra/k6/guards.js` signs in up to 1,000 seeded phones (real device keys from the seed, signed payloads exactly like the app), clocks them in, then sends **1,000 location points a second** (4 per upload, a phone's 2-minute batch) and **35 patrol ticks a second** for 5 minutes while one office browser times the live map over its WebSocket. `infra/k6/admin.js` has office users click through the 16 busiest pages of a **5,000-guard company** (Home, Today, Live map, Staff, Schedule, Alerts, Patrols, Reports, Pay, Review queue…). Thresholds fail the run on a missed target. Everything (k6, API, worker, Postgres, Redis) ran on **one 4-core Windows PC** with Docker, so the numbers are a floor, not a ceiling. **Results (docs/LOAD_TEST.md):** no failed requests and no lost points in any run. Office pages are under 1 s for one person; the pay preview takes about 1.4 s. The phone-side rates could **not** be shown: the PC got about 50 points/s through, and Docker Desktop froze at 25 % and at full rate. **The phone targets and 60,000 guards on shift must be proven on a production-size server with a separate load machine before many companies** (scale plan in LOAD_TEST.md; founder go-live list).

### D-114 · Security review fixes

**Decision.** From the review (`docs/SECURITY.md`): (1) trusted proxy hops (D-110); (2) API reference pages `/docs` off in production unless `API_DOCS=on`; (3) admin website headers: a Content-Security-Policy for frames, base, forms and objects, and a Permissions-Policy (no camera, microphone, location, payment, USB); (4) the spreadsheet library's old sub-packages (`unzipper`, `uuid`) forced to patched versions; (5) SMTP sign-in (`SMTP_USER` / `SMTP_PASSWORD`) for real email companies; (6) **`COOKIE_DOMAIN` is required in production** — the admin website reads the API's anti-forgery cookie, so with separate `app.` and `api.` addresses and no shared cookie domain every office save failed (found while writing RUNBOOK §4; compose now refuses to start without it). Script restrictions in the CSP are not set (Next.js inlines scripts; a nonce policy needs per-request rendering) — an accepted gap. **Why.** SPEC §16.

### D-115 · Long id lists are one array parameter

**Decision.** Queries over "these guards / these shifts" use `= ANY($1::uuid[])` with the whole list as **one** parameter (`anyUuid()` in packages/db) instead of `IN (a, b, …)`. **Why.** Found by the load test: closing or previewing pay for a 5,000-guard company sends ~150,000 shift ids, which overflowed Postgres' 65,535-parameter limit and failed. Also: the demo seed closes last month's pay through the app role (RLS on), so a second demo company in the same database is never mixed in.

### D-116 · Nightly integrity seals (the optional hash chain)

**Decision.** Every night at 01:30 UTC the worker writes, per company and per UTC day, a SHA-256 over that day's **attendance events** and **activity-log rows** (columns that never change, in id order) **chained to the previous day's seal** (`integrity_seals`, append-only, read-only for companies). `verifySeals` recomputes them: a changed or deleted row shows as `changed` on its day; a replaced seal shows as `chain_broken`. Missed nights are caught up (up to 31 days). **Why.** Rows are already append-only for the app; a seal also exposes edits made straight in the database (a hand edit, an old copy restored) — useful in a pay or attendance dispute. Kept simple: per day, not per row, so it costs one query per company per night. **Not built:** a screen for it (RUNBOOK §4.6 has the command); publishing the daily digests outside the platform (true tamper-evidence against the operator) — later if customers ask.

### D-117 · Query tuning from the load test

**Decision.** Three changes and one non-change, with measurements in LOAD_TEST.md "Query tuning":

1. Long id lists go in as one array parameter (D-115).
2. Pay previews in progress, or finished in the last 5 s, are shared per company and month. With 5 office people at once, the preview's p95 went from 7.4 s to 3.3 s and other pages from 2.2 s to under 0.25 s. Closing a month never uses a shared preview.
3. Pay groups leave per guard before matching it to shifts.
4. The pay query's small sort-to-disk stays: a bigger `work_mem` made it slower, because Postgres then stopped using parallel workers.

**Why.** SPEC §15: run `EXPLAIN ANALYZE` on hot queries and record the results.

### D-118 · Final usability round: prepared, run by the founder

**Decision.** `docs/UX_TEST.md` "Phase 10 final usability round": 7 guard tasks (set up, clock in, tick a patrol, read and hear pay, the reason for a deduction, SOS, clock out offline) for at least 5 guards of different reading levels on a low-end Android phone, and 6 office tasks (site with a fence, guard with a salary, a week of shifts in under 10 minutes; who is late; why a pay amount; a guard's data copy) for at least 2 office testers. Phase 10 is only approved after it passes and what confused testers is fixed. **Why.** SPEC §5.4; Claude cannot test with people.

### D-119 · A guard's personal data: download, and erase after they leave (founder: check with a lawyer)

**Decision.** Guard → **Personal data** (Owner and Admin only, new permission `privacy.manage`, both in the activity log):

- **Download data:** one JSON file with everything kept about the guard (details, consents, phones, salary history, shifts, clock-ins with places and checks, corrections, patrols, site-boundary events, location points, leave, adjustments, payslips, pay questions) and 24-hour links to their photos and voice notes. Never: password / PIN hashes, authenticator, phone keys.
- **Erase data:** only for a guard who is **switched off** and whose every worked month has **closed pay**; the owner types a reason (10+ letters) and the guard's badge number. Removed at once: name (→ "Erased person"), phone, badge, email, sign-in, payout account, face photo, clock-in photos, patrol photos and voice notes; the phone is unlinked and future shifts cancelled; the person can never be restored (`users.erased_at`, migration 0011). **Kept:** pay records and payslips as issued, attendance events and the activity log (legal and pay-dispute records, and append-only); location points and patrol ticks go by their normal 90-day / 12-month rules. The log entry has the reason, never the name.

**Why.** SPEC §16 requires "export or delete a guard's personal data on request" and no phase had built it. Erasing everything would break payslips and the legal pay history; keeping pay and attendance under a nameless id is the usual approach. **Founder:** ask a lawyer which records Sierra Leone (and each country you sell to) requires you to keep, and for how long; change what is kept if needed.

### D-120 · SMS: Africa's Talking and Twilio both built; the founder picks one

**Decision.** `SMS_PROVIDER` is `console` (default), `africastalking` or `twilio`. Both senders are plain HTTP calls in `apps/worker/src/notify/senders.ts` (no SDKs), with tests. The text is one line, "title: message", at most 300 letters (about 2 SMS parts). A wrong or blocked number is a permanent failure (the next channel, email, is used at once). "No credit", rate limits and the company being down are retried. The worker refuses to start when the chosen company's keys are missing. In production, SMS counts as "set up" on My alerts and Settings → Alerts once a company is configured. **Why.** The founder will pay for one tomorrow (go-live list). Africa's Talking is usually cheaper and better connected in West Africa; Twilio covers more countries. Building both means the choice is just a settings change. **Not built:** SMS delivery reports (the message shows "sent" when the company accepts it); a phone-number check before sending (the company rejects bad numbers).

### D-121 · The morning report email can be switched off per contact

**Decision.** `users.daily_report_off_at` (migration 0012). A client contact switches the morning report email off or on in the client portal (**Emails**). The office does it on **Settings → Users** (permission `users.manage`). Each change is in the activity log, with who made it (contact or office). A switched-off contact still sees and downloads every report in the portal. The email now says how to stop it. Only client contacts have the switch; guards and office people never get this email. **Why.** SPEC §12.3 and email good practice: people must be able to stop regular emails without asking. This was listed as not built in Phase 8. **Not built:** a one-click unsubscribe link in the email itself. That needs a signed link that works without signing in; add it if contacts ask, or if an email company requires a `List-Unsubscribe` header.
