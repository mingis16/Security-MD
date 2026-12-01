# Build Brief — Multi-Tenant Security Workforce Platform (v2)

> Codename: `guardops` (internal only). Keep the product's display name in one config value (`APP_NAME`) so it can be rebranded without code changes.
>
> **Changelog v2:** new Section 5 (Design & usability for low-literacy users); new Section 10 (Patrols with Admin-set intervals, proof of location, optional comments, and a low-load database design); new Section 11 (Monthly salary → daily wage, automatic deductions, payslips); data model, onboarding wizard and roadmap updated to match.

---

## 1. Working agreement (read first, follow always)

You are the lead engineer building a production SaaS product with me. I am the founder and product owner. I will sell this platform to many private security agencies, so multi-tenancy, data isolation, scalability, reliability, and **ease of use for people with little formal education** are non-negotiable.

1. **Build in phases (Section 18). Never start the next phase without my explicit OK.** Do not try to build everything at once.
2. Start each phase by re-reading the relevant sections. Then give me a short plan: modules, files, migrations, key decisions and risks. Wait for my approval before writing code.
3. End each phase by running lint, typecheck and all tests. Fix any failures, and never weaken or delete tests to make them pass. Then update `docs/PROGRESS.md`, give me a plain-language summary and a manual test checklist, and stop.
4. In Phase 0, create `CLAUDE.md` at the repo root. It holds a project summary, the commands (dev/test/lint/migrate/seed/simulate), our conventions, and a pointer to this spec. Keep it current.
5. `docs/PROGRESS.md` is the hand-off note. It records the current phase, what's done, what's next, known issues and stubs, so a fresh session can resume from it.
6. When this spec is ambiguous, pick the simplest option that still meets the scale targets (Section 3). Record it in `docs/DECISIONS.md` as context → decision → why, and carry on. Only stop to ask me about decisions that are expensive to reverse: data model, auth, money, privacy.
7. Use the latest stable version of every dependency. For fast-changing APIs (Expo, Next.js, NestJS, Android location/integrity APIs), check the current official docs instead of relying on memory.
8. Never fake functionality silently. If you stub something, name it `STUB`, make it obvious in the UI and logs, and list it in PROGRESS.md.
9. Commit in small, working increments with clear messages. Never commit secrets; maintain `.env.example`.
10. Explain trade-offs briefly in plain language. I am not a specialist in every area.
11. The decisions in Section 4 are locked. Only revisit one if you hit a hard blocker; then explain the problem and propose an alternative.

---

## 2. Product summary

A multi-tenant SaaS that lets private security agencies **prove their guards show up at the assigned post on time, patrol regularly, stay for the whole shift, and are who they claim to be**. Guards are paid fairly and transparently based on that proof, and agencies can show the proof to their own clients.

| Surface | Users | Purpose |
|---|---|---|
| Guard mobile app (Android first, iOS too) | Guards | Verified clock in/out, patrol ticks with optional notes, SOS, wellness checks, "My Pay" |
| Agency admin web app | Owners, admins, ops managers/dispatchers, supervisors, payroll | Live operations, staff & salaries, scheduling, patrols, alerts, verification review, payroll, reports |
| Client portal (read-only web) | The agency's customers (banks, hotels, malls, embassies, NGOs, mines) | Live guard presence, patrol completion and attendance reports for their sites |
| Platform console (web) | Me / platform staff | Manage agencies (tenants), plans, billing, usage, support |

Cheating and failure cases the system must defeat or handle:
1. **GPS spoofing:** fake-GPS apps used to clock in from home.
2. **Buddy punching:** one guard carries a colleague's phone to clock both in.
3. **Shift abandonment:** clock in on site, leave, come back for clock-out.
4. **Device time manipulation:** changing the phone clock to hide lateness.
5. **Fake or skipped patrols:** ticking "patrol done" from outside the site, ticking several patrols at once, or never patrolling.
6. **Indoor, basement and high-rise GPS failure:** honest guards who can't get a fix must still be able to work.

**Non-goals for v1:**
- CCTV integration.
- Paying salaries out. We calculate pay and export it; we don't send money.
- Incident-report UI. Build the module boundary only.
- Automated face matching. Only the interface exists in v1 (Section 9.4).
- Native desktop apps.
- Scheduled meal breaks.

---

## 3. Market context & scale targets

**Launch market: Sierra Leone and West Africa. It must also work for agencies anywhere.** Design for:
- **Phones:** mostly low-cost Android (Tecno, Infinix, itel, Samsung A-series) with 2–3 GB RAM and 5–6" screens. Their OEM battery managers aggressively kill background apps.
- **Networks:** patchy, expensive mobile data (2G/3G/4G), frequent offline periods and power cuts.
- **Messaging:** WhatsApp is the main business channel; SMS is the fallback.
- **Users:** many guards, and some admins, have limited reading skills. Several languages are in use: English by default, i18n-ready for Krio, French and others.
- **Locale:** country, timezone, currency (e.g. SLE, NGN, GHS, USD) and locale are set per tenant. Store all times in UTC.

**Scale targets.** Design for these from day one and prove them with load tests in Phase 10:
- **Tenants:** 200+ agencies; a single tenant can have up to 5,000 guards; 100,000 guard accounts in total.
- **Concurrency:** up to 60,000 guards on shift at the same time.
- **Location ingestion:** about 1,000+ points/second sustained, from batched uploads.
- **Patrol ticks:** about 35/second sustained (60,000 guards on 30-minute patrols).
- **Clock-in and patrol API:** p95 under 400 ms, excluding photo upload.
- **Live map:** updates arrive in under 5 s.
- **Admin pages:** under 1 s for a 5,000-guard tenant, with server-side pagination everywhere.
- **Guard app:** cold start under 3 s on a 2 GB RAM phone, and every tap gets visible feedback within 100 ms.

---

## 4. Locked technical decisions

**Monorepo:** pnpm workspaces + Turborepo, TypeScript `strict` everywhere, and shared ESLint/Prettier/tsconfig.

```
apps/
  api/        NestJS (Fastify adapter): REST (/v1) + OpenAPI + WebSocket gateway
  worker/     NestJS standalone: BullMQ processors, schedulers, ingestion, PDFs, payroll
  admin/      Next.js (App Router): agency admin, client portal, platform console (separate route groups)
  guard/      React Native + Expo (dev builds via EAS Build; NOT Expo Go)
packages/
  shared/     zod schemas, types, enums, permission matrix, TenantSettings schema,
              pure calculators (payroll, patrol slots), i18n keys
  ui-tokens/  design tokens (colors, spacing, type, radii) → Tailwind config + React Native theme
  db/         Drizzle ORM schema + SQL migrations (RLS policies, triggers, PostGIS, Timescale)
  config/     eslint, tsconfig, prettier presets
infra/
  docker/     docker-compose.yml (dev), Dockerfiles, docker-compose.prod.example.yml
  k6/         load-test scripts
tools/
  simulator/  CLI that simulates guards (sales demos + load testing)
docs/         SPEC.md (this file), DECISIONS.md, PROGRESS.md, RUNBOOK.md, PRIVACY.md, LOAD_TEST.md, UX_TEST.md
```

**Data and backend**

| Concern | Choice |
|---|---|
| Database | PostgreSQL 16+ with **PostGIS** and **TimescaleDB**. Locally, use the `timescale/timescaledb-ha` image, which bundles PostGIS |
| ORM | Drizzle ORM. Use raw SQL for spatial queries, RLS policies, triggers, hypertables and bit operations |
| Redis | BullMQ, Redis Streams (location ingestion), sorted sets (patrol due times), Socket.IO Redis adapter, rate limits, latest positions |
| Realtime | Socket.IO over WebSocket transport only (so no sticky sessions), with tenant-scoped rooms |
| Domain events | Transactional outbox table → worker, so totals and alerts stay consistent with the data |
| Object storage | S3-compatible: MinIO locally, Cloudflare R2 or AWS S3 in production. Private buckets with presigned URLs |
| Money | Integer minor units (`bigint`) + ISO currency code. **Never floating point.** Use Dinero.js v2 or equivalent integer math, and format with `Intl.NumberFormat` in the tenant's locale |
| PDFs & spreadsheets | `@react-pdf/renderer` in the worker (no headless browser needed) and `exceljs` for XLSX |
| Auth | Built in NestJS: argon2id; 15-minute JWT access tokens + rotating refresh tokens stored hashed; TOTP MFA for admin roles; httpOnly cookies on web |
| Messaging | Provider interfaces for push (Expo Push/FCM), WhatsApp Business Cloud API, SMS (e.g. Twilio or a regional aggregator with good Sierra Leone delivery) and email (SMTP/Resend). Dev uses console providers + Mailpit |

**Frontends**

| Concern | Choice |
|---|---|
| Admin UI | Tailwind + shadcn/ui, Lucide icons, TanStack Query, TanStack Table (virtualized), react-hook-form + zod, next-intl |
| Maps | **MapLibre GL JS** (no Mapbox licence costs) + supercluster; Terra Draw for site boundaries; OSM-based tiles from a configurable provider |
| Mobile UI | NativeWind (same tokens as web), lucide-react-native, FlashList, Hermes engine, react-native-reanimated (light use only) |
| Mobile platform | expo-location + expo-task-manager, expo-camera, on-device face detection (Google ML Kit via a maintained RN library), expo-sqlite (offline queue), expo-secure-store, expo-notifications (local reminders), expo-speech (read-aloud), expo-haptics, i18next |

**Quality and operations**

| Concern | Choice |
|---|---|
| Testing | Vitest (unit), Testcontainers Postgres (integration), Supertest (API e2e), Playwright (admin e2e), jest-expo (mobile), k6 (load) |
| Observability | pino JSON logs (always with tenant_id and request_id), OpenTelemetry traces, Sentry (api/admin/mobile), Prometheus metrics, `/health` + `/ready` |
| CI/CD | GitHub Actions: lint, typecheck, test, build and Docker images; EAS Build for the app |
| Hosting | Start with one VPS running Docker Compose, plus automated backups. Scale path: managed Postgres (Timescale-capable), N stateless api/worker replicas behind a load balancer, managed Redis. Document both in RUNBOOK.md |

**Architecture style: modular monolith.** NestJS modules with clear boundaries: auth, tenancy, users, sites, scheduling, attendance, verification, patrols, tracking, alerts, notifications, payroll, reports, billing, platform. No microservices.

---

## 5. Design & usability (applies to every screen)

The product must look **clean and professional**. It must also be **usable by a guard who reads very little** and by an admin with basic computer skills, without training.

### 5.1 Universal rules
- **One screen, one main job.** Every screen has a single obvious primary action. No task takes more than 3 taps or clicks from the home screen.
- **Never text alone.** Every action shows an icon, a color and 1–3 plain words.
- **Fixed color meanings across the whole product:** green = done / OK / go; amber = wait / warning; red = problem / stop / emergency; grey = not available yet. Never rely on color alone; always pair it with an icon or shape (for color-blind users). Agency branding can change the primary color and logo, **never** the status colors.
- **Plain words, no jargon.** UI copy is written at roughly primary-school reading level. Technical terms exist only in code:

| In code | Shown in the UI |
|---|---|
| tenant | Company |
| geofence | Site boundary |
| shift assignment | Shift |
| roster template | Shift pattern |
| attendance event | Clock-in / Clock-out |
| flagged / verification review | Needs checking |
| override | Correction |
| escalation | Alert to supervisor |
| post orders | Instructions |
| deduction / addition | Money taken off / Money added |

- **Feedback for every action:** a sound, a vibration (mobile) and a big ✓ or ✗ animation. Errors tell the person what to do next, with a picture (e.g. "Walk closer to the gate"). Never show error codes.
- **Professional finish:**
  - Design tokens in `packages/ui-tokens`, on an 8-pt spacing grid.
  - One typeface: Inter on web, the system font on mobile.
  - One icon set (Lucide).
  - Skeleton loaders, no layout shift, and consistent page structure.
  - Numbers formatted for the locale and right-aligned in tables.
- **Accessibility:** WCAG 2.2 AA contrast; layouts still work at 130% font scale; full keyboard navigation on web.

### 5.2 Guard app (low literacy, low-end phones, outdoor use)

**Navigation**
- A bottom bar of up to 4 big icon tabs: **Home**, **My Shifts**, **My Pay**, **Help**.
- A red **SOS** button is always reachable in one tap.

**Sizing and readability**
- Primary buttons are at least 64 dp tall and full-width.
- Text is at least 18 sp; key numbers (countdown, money) at least 28 sp.
- Main actions sit in the bottom half of the screen for one-handed use.
- High contrast for sunlight.
- An automatic dark theme at night for night shifts.

**Reading aloud**
- A 🔊 button on every screen reads it aloud in the chosen language. Use expo-speech where the device has a voice for that language. For languages without device voices (e.g. Krio), use pre-recorded audio clips bundled in the app.

**No typing required**
- The PIN uses a large number keypad.
- Reports use icon chips.
- Free text and voice notes are always optional.

**First launch and help**
- The first screen is a language picker showing each language in its own name, with audio.
- Then a 3–4 screen picture tutorial (skippable, replayable from Help).
- **Help** has a big "Call my supervisor" button and a "WhatsApp my supervisor" button.

**Low-end performance**
- Lists use FlashList; animations are minimal; screens are lazy-loaded.
- Images are compressed and cached.
- Report the APK size at the end of every mobile phase and keep it as small as practical.

**Branding:** the agency's logo and name appear on the login and home screens (white-label).

### 5.3 Admin web app
- **Sidebar with icons and labels, grouped:**
  - **Operations:** Home, Live Map, Today, Alerts (with a count badge), Patrols.
  - **Manage:** Staff, Sites, Schedule.
  - **Money & Reports:** Pay, Reports.
  - **Settings.**
- **Home** shows big summary cards (On duty now · Late · Absent · Patrols done today · Open alerts). New agencies also see a **setup checklist** with progress: 1. Add your sites → 2. Add your staff → 3. Make the schedule → 4. Invite supervisors → 5. Send the app to guards.
- **Empty pages** explain in one sentence what the page is for and show a big "Add your first …" button.
- **Consistent page layout:** title + one primary button at the top right, a filter bar, then a table or cards.
- **Forms:**
  - Short and split into sections, with recommended defaults pre-filled.
  - Inline validation in plain words.
  - Live previews (e.g. the daily wage appears as the salary is typed).
  - A "?" tooltip next to any term that might confuse.
- **Mistakes:** deletes ask for confirmation in plain words and show an **Undo** toast (soft delete).
- **Search:** global search (Ctrl/⌘ K) for staff, sites and clients.
- **Small screens:** fully responsive, with a bottom navigation on phones (supervisors work from phones).

### 5.4 Usability acceptance tests (record results in `docs/UX_TEST.md`)
- **Guards:** test with at least 5 real guards of different reading levels, using a low-end Android phone. Without help, each guard must be able to clock in, tick a patrol, read their pay and find SOS, all within 2 minutes.
- **Admins:** a person with basic computer skills, without help, must be able to add a site, add a guard with a salary, and schedule a week of shifts in under 10 minutes.
- Fix whatever confuses testers before the phase is approved.

---

## 6. Roles & permissions

- **Platform roles:** `SUPER_ADMIN`, `PLATFORM_SUPPORT`.
- **Tenant roles:**
  - `OWNER`, `ADMIN`.
  - `OPS_MANAGER` (dispatcher).
  - `SUPERVISOR`, scoped to assigned sites.
  - `PAYROLL`.
  - `GUARD`.
  - `CLIENT_VIEWER`, scoped to one client's sites and read-only.
- **Salary and pay data** is visible only to `OWNER`, `ADMIN` and `PAYROLL`. Each guard sees only their own pay. Supervisors and client viewers never see pay. Every salary change and every payroll export is audit-logged.
- **Enforcement:**
  - Define the permission matrix once in `packages/shared` and enforce it in API guards.
  - Postgres RLS enforces tenant isolation as a backstop.
  - Supervisor and client scoping is enforced in queries and covered by tests.

---

## 7. Multi-tenancy (critical)

- **Shared database, shared schema.** Every tenant-owned table has `tenant_id uuid not null`, and indexes lead with `tenant_id`.
- **RLS on every tenant table**, with the policy `tenant_id = current_setting('app.tenant_id')::uuid`.
  - The app's DB role is not a superuser and has no `BYPASSRLS`.
  - Every request runs in a transaction that does `SET LOCAL app.tenant_id = ...`. This is safe with PgBouncer transaction pooling.
- **Cross-tenant code.** Platform and worker code that must cross tenants uses a separate, explicitly named DB role and code path. Every cross-tenant access is audit-logged.
- **Namespacing.** Redis keys, WebSocket rooms, job payloads and S3 object keys are all namespaced by tenant (`tenants/{tenantId}/...`).
- **Tenant lifecycle:** `trial → active → past_due → suspended → archived`. A suspended tenant gets read-only admin access, and its guards are blocked with a clear message.
- **Plan limits** are enforced server-side: active guards, sites, features, message quota and data retention.
- **Automated isolation test suite.** For every tenant table, try cross-tenant SELECT/INSERT/UPDATE/DELETE. Every attempt must fail. The suite runs in CI and is never skipped.
- **Future-proofing.** Keep all data access behind the tenant context, so a very large tenant could later move to a dedicated database.

---

## 8. Data model

**Conventions**
- UUID v7 ids, generated in the app; `created_at` and `updated_at` on every table.
- Soft delete (`deleted_at`, restorable for 30 days) on editable entities.
- All times in UTC. Geometry in SRID 4326, with `geography` casts for distances in meters.
- Money is stored as `bigint` minor units plus `currency char(3)`.

Refine these tables in the Phase 1 plan and record any changes in DECISIONS.md.

**Tenancy and billing**
- `tenants`: name, slug, status, plan_id, country, timezone, currency, locale, branding (logo, primary color) and `settings jsonb`. The settings are validated by the zod `TenantSettings` schema and hold the wizard choices, pay rules and patrol defaults.
- `plans`, `subscriptions`, `invoices`, `payments`, `usage_daily`: platform-level billing.

**People and devices**
- `users`:
  - Identity: tenant_id (null for platform staff), role, full_name, phone, email, badge_number.
  - Sign-in and status: pin_hash/password_hash, status, preferred_language.
  - Records: reference_photo_key (the enrolled face), consent records, employment_start, employment_end.
- `user_site_scopes`: site scoping for supervisors and client viewers.
- `devices`: user_id, platform, model, OS/app versions, **public_key**, attestation status, bound_at, revoked_at, last_seen_at. One active device per guard.

**Sites and scheduling**
- `clients`: the agency's customers.
- `sites`:
  - client_id, name, address, timezone.
  - `geofence geometry(Polygon)` (GIST index), center point, indoor flag, accuracy-threshold override.
  - Patrol setting overrides (nullable = inherit).
- `posts`: positions within a site, each with **instructions** (post orders) and nullable patrol overrides. Duties belong to the post, so a replacement or double-shift guard inherits them automatically.
- `checkpoints`: QR/NFC tags (post_id, tag_uid, location, route order, secret for signed payloads).
- `roster_templates`: recurring shift patterns (e.g. 06:00–18:00 daily, or 4-on/4-off day/night rotations) that generate `shifts` ahead of time.
- `shifts`: post_id, site_id, start_at, end_at, required_guards, status.
- `shift_assignments`: shift_id, guard_id, status (`scheduled | confirmed | on_duty | completed | late | no_show | replaced | cancelled | on_leave`), replaced_by, is_overtime, is_secondary (double shift), late_minutes, early_leave_minutes, final_outcome (set when the shift ends).

**Attendance**
- `attendance_events` is **append-only** (Section 9.8). It stores every verification signal, so supervisors can see why anything was flagged. Fields:
  - Ids: id (a client-generated UUID, which is also the idempotency key), tenant_id, guard_id, assignment_id, device_id.
  - `type`: `CLOCK_IN | CLOCK_OUT | ZONE_EXIT | ZONE_RETURN | CHECKPOINT_SCAN | PRESENCE_CHECK | SOS | WELLNESS_ACK | WELLNESS_MISSED | TRACKING_LOST | TRACKING_RESUMED`.
  - Time: client_time, server_received_at, trusted_time, and `time_source` (`server | monotonic_anchor | gnss | unverified`).
  - Location and device: location `geometry(Point)`, accuracy_m, is_mock, integrity_verdict, signature_valid, was_offline.
  - Identity: selfie_key, liveness_result, face_match_score.
  - Verdict: verification_score (0–100), verification_reasons (jsonb), and `decision` (`accepted | flagged | rejected`).
- `attendance_reviews` and `attendance_overrides`: append-only. Every correction requires a reason.

**Patrols (Section 10)**
- `patrol_status`: **one row per shift assignment.**
- `patrol_logs`: a Timescale hypertable.

**Pay (Section 11)**
- `staff_compensation`: salary history.
- `leave_records`, `public_holidays`.
- `pay_periods`, `pay_adjustments`, `pay_running_totals`, `payroll_lines`, `payslips`.

**Tracking and operations**
- `location_pings` is a **Timescale hypertable**: time, tenant_id, guard_id, assignment_id, geom, accuracy_m, speed, battery_pct, is_mock.
  - Only recorded during shifts.
  - Compressed after 7 days; retention per plan (default 90 days).
- `alerts`: type, severity, status (`open | acknowledged | resolved`), refs, assigned_to, timeline (jsonb).
- `escalation_rules`, `notifications_log`.
- `audit_logs`: append-only.
- `outbox`: domain events for the worker.
- `incidents`: post-MVP; module boundary only.

---

## 9. Verification engine (zero-trust)

**Principle: the phone is untrusted, and the server decides.** Every clock-in/out, patrol tick and checkpoint scan gets a `verification_score` and human-readable `verification_reasons`.

- **Hard reject** only for high-certainty fraud: mock location detected, failed device integrity, a wrong or revoked device, or an invalid signature.
- **Flag for review** ("Needs checking") for ambiguous signals: poor accuracy, offline with unverified time, QR-only verification, an uncertain face match, or low movement between patrols. The event is accepted provisionally and goes to a review queue. Locking out honest guards kills adoption, so ambiguous cases go to a human instead.

**Strictness levels**, chosen in the onboarding wizard. Device integrity and signature checks are always on.
- **Standard:** GPS site boundary with a configurable buffer (e.g. 50–150 m).
- **Strict:** Standard + a live selfie with liveness at clock-in/out.
- **Maximum:** Strict + a physical QR/NFC scan at the post. Patrols use checkpoint mode.

### 9.1 Location
- The app sends raw `lat, lng, accuracy_m, fix_time`. The server checks `ST_Covers` / `ST_DWithin` (geography, meters) against the site polygon + buffer.
- **Poor accuracy:** if accuracy is worse than the threshold (default 50 m), the app asks the guard to wait for a better fix, step outside, or use the QR/NFC fallback.
- **Impossible travel:** flag or reject if the speed between consecutive known points is unrealistic (default over 150 km/h).

### 9.2 Mock-location detection
- **Android:** `Location.isMock()` (API 31+) and `isFromMockProvider()` on older versions. expo-location exposes a `mocked` flag; verify it in the current docs.
- **iOS:** `CLLocation.sourceInformation.isSimulatedBySoftware` (iOS 15+).
- **On detection:** block the action, log it and alert the supervisor.

### 9.3 Device integrity & binding
- **Integrity:** use the Android Play Integrity API and iOS App Attest through an Expo-compatible native module. **Verify verdicts on the server.** Detect root/jailbreak and emulators.
- **Signing:** at enrollment, the app generates a hardware-backed keypair (Android Keystore / iOS Secure Enclave), and the public key goes in `devices`. **Every event payload is signed** and verified on the server.
- **New phone:** moving to a new phone needs an admin-issued activation code, and the old device is revoked.
- **Limits:** device binding stops logins from other phones. It does **not** stop buddy punching, where a colleague carries your bound phone to site. The selfie (9.4) stops that.

### 9.4 Selfie + liveness (anti-buddy-punching)
- **Capture:** in-app camera only; gallery uploads are impossible. The guard gets a randomized challenge (blink, turn head or smile), checked by on-device face detection.
- **Upload:** compress to a ~640 px JPEG (target under 100 KB) and upload via presigned URL to a private bucket.
- **Server processing:** the server stamps a watermark (guard, site, **server UTC time**, coordinates) and strips EXIF data.
- **Face matching** goes through a `FaceMatchProvider` interface.
  - v1 is human review: a side-by-side comparison in "Needs checking", plus random sampling of a configurable percentage of clock-ins.
  - An automated provider can be added later behind the same interface, enabled per plan.
- **Consent:** photo/biometric consent is recorded at enrollment, and retention is configurable per tenant.

### 9.5 Time integrity
- **Never trust the device clock.** Online events use `server_received_at`.
- **Time anchor.** On every successful sync, the app stores an anchor of `(server_time, device_monotonic_elapsed_ms, boot_id)`.
- **Offline events:**
  - If the phone hasn't rebooted since the anchor, time = `anchor.server_time + (event.elapsed − anchor.elapsed)`.
  - If it has rebooted, use the GNSS fix time.
  - If neither is available, set `time_source = unverified` and flag the event.
- **Clock tampering:** if the device clock is more than 2 minutes off, add reason `CLOCK_TAMPERED` and flag the event.

### 9.6 QR / NFC fallback
- **QR codes are supporting evidence only.** A static QR code can be photographed and scanned from home, so it is never proof on its own.
- **QR payload:** a signed token (checkpoint id + HMAC). A QR-based clock-in always needs the selfie, and is flagged if GPS is also unavailable.
- **NFC:** support NFC tags. For high-security tenants, support NTAG 424 DNA tags with SUN messages, which produce a new cryptographic code on each tap, so tags can't be copied.
- **Admin tools:** admins can print QR posters (PDF) and rotate tag secrets.

### 9.7 Presence during the shift (anti-abandonment)
- **Tracking window:** after clock-in, a foreground service tracks location until clock-out, and only then.
- **Leaving the site:** if the guard stays outside the boundary past the grace period (default 5 min), record `ZONE_EXIT` and raise a red alert. Coming back records `ZONE_RETURN`.
- **"Left site" vs "tracking lost":** keep these separate.
  - Left site means the pings are outside the boundary. This is red.
  - Tracking lost means no pings for N minutes, because the phone is off, has no signal, or the app was killed. This is amber, and the guard gets a push/SMS asking them to reopen the app.
- **Random presence checks (optional):** "Tap and take a selfie within 3 minutes."

### 9.8 Immutability
- **Append-only tables:** `attendance_events`, `attendance_reviews`, `attendance_overrides`, `patrol_logs` and `audit_logs`. The app's DB role can only INSERT/SELECT, and a trigger rejects UPDATE/DELETE.
- **Corrections:** admin corrections never change raw records. They create correction rows with a reason, and reports show both the original and the corrected values.
- **Phase 10 (optional):** add a per-guard hash chain on events for tamper evidence.

---

## 10. Patrols

Guards must patrol their site at an interval **the Admin sets** (typically every 30–45 minutes). They prove each patrol with a tick, which **only works inside their assigned site**. A short note after each patrol is optional. Admins and clients see how many patrols were completed.

### 10.1 Patrol settings (Admin decides)
Settings inherit from tenant default → site → post (the most specific wins). They are edited in Settings → Patrols, and on each site/post page.

| Setting | Default | Allowed |
|---|---|---|
| Patrols on | On | On / Off |
| Interval | 30 min | 15–120 min (e.g. 30 or 45) |
| Early window (can tick this early) | 5 min | 0–15 |
| Grace (counts as on time until) | 10 min | 0–30; early + grace must be less than the interval |
| Mode | Tick (inside site boundary) | Tick / Checkpoints (scan the post's tags in route order) |
| Note after patrol | Optional | Optional / Required when an issue is reported |
| Photo / voice note | Off | Plan features |
| Alert after consecutive missed patrols | 2 | 1–5 |
| Low-movement check | Off | On (flag if the guard moved less than X m since the last patrol) |

The settings in force are **copied onto the shift at clock-in**, so a mid-shift change applies from the next shift.

### 10.2 Patrol schedule: computed, never pre-created
- **Slots:** slot *k* is due at `scheduledStart + k × interval`, for k = 1, 2, … while due < scheduledEnd. Example: a 12-hour shift at 30 min = 23 slots. Implement this as a pure function in `packages/shared/patrol`, used by the API, worker, admin and app alike.
- **Before clock-in:** slots due before the guard clocked in **don't count**. Lateness is already handled by the pay rules, so there's no double penalty.
- **Status of a slot:**
  - **ON_TIME:** ticked within [due − early, due + grace].
  - **LATE:** ticked after that, but before the next slot's window opens.
  - **MISSED:** never ticked.
- **Slot identity:** the server derives the slot index from the trusted time. The client's claimed slot is advisory only.

### 10.3 Guard experience (2 taps for the normal case)
- **Home screen patrol card:** a progress ring "Patrol 5 of 23", a countdown "Next patrol in 12 min" and one big button.
- **Button states:**
  - Grey 🕑 "Not time yet — 12 min".
  - Grey 📍 "Go back to your site" (outside the boundary).
  - Green ✓ "PATROL DONE".
  - Amber ⚠ "PATROL LATE — DO IT NOW".
- **Reminders:** reminders are **local notifications scheduled on the phone** (sound + vibration + spoken "Time for your patrol"). They work offline and put zero load on the server. Re-arm them after every tick and at clock-in.
- **Quick report:** after tapping, a sheet shows big icon chips. **✓ All clear** is pre-selected (one more tap saves it). The others are 💡 Light not working · 🚪 Door/gate open · 👤 Suspicious person · ⚠️ Damage · 🔥 Fire/smoke/water · ••• Other. A note (up to 280 characters) is optional, and so are a photo and a voice note (up to 30 s) if enabled. "Save" and "Skip note" are both big buttons.
- **Checkpoint mode:** the card shows "2 of 4 points scanned". The patrol completes when all the route's tags are scanned within the slot window.
- **Offline:** the tick is saved locally with trusted time, location and signature, then synced later. The server still validates everything.

### 10.4 Server validation
- **Checks** (the same zero-trust rules as clock-in):
  - An active on-duty assignment.
  - Inside the site boundary (PostGIS + accuracy threshold).
  - Not a mock location, with a valid device signature.
  - Trusted time inside an open slot.
  - The slot not already completed.
- **Low-movement check (optional):** distance moved since the previous patrol, computed from location pings already collected. Below the threshold, add `LOW_MOVEMENT` and flag the tick, but don't reject it.
- **Issue chips:** any chip other than All clear creates an alert for the supervisor. "Suspicious person" and "Fire/smoke/water" are high priority by default; the rest are low priority.

### 10.5 Low-load database design (important)
**One row per shift holds the whole patrol picture.**
- `patrol_status` (PK `assignment_id`, plus tenant_id) is created at clock-in with:
  - Config: interval, early and grace values.
  - Counts: `expected_count`, `completed_count`, `on_time_count`, `late_count`, `missed_count`.
  - Slot maps: `completed_slots bit(128)`, `late_slots bit(128)`, `missed_slots bit(128)`. 128 bits covers a 24-hour shift at 15-minute intervals.
  - `last_patrol_at`, `next_due_at`.

**Recording a patrol is a single atomic update.**
- The update is `UPDATE … SET completed_slots = set_bit(completed_slots, k, 1), completed_count = completed_count + 1, … WHERE assignment_id = $1 AND get_bit(completed_slots, k) = 0 RETURNING …`.
- This one statement **guarantees one tick per slot**: double taps and offline replays are harmless, idempotent successes. It also keeps the counts current without ever counting rows. There's no lock contention, because each guard only touches their own row.

**Evidence goes into `patrol_logs`.**
- `patrol_logs` is a Timescale hypertable with one small row per completed patrol: time, tenant_id, assignment_id, guard_id, site_id, slot, status, point, accuracy_m, verification_score, reasons, `issue_codes smallint` (a bitmask, so the chips cost 2 bytes), and nullable comment, photo_key and voice_key.
- An "All clear" row is tiny.
- Rows are compressed after 7 days. Retention follows the plan (default 12 months, because clients may dispute).

**Missed patrols are detected without scanning tables.**
- A Redis sorted set `patrol:due` holds score = the moment the current slot becomes missed, and member = `tenant:assignment`.
- Every minute the worker takes only the overdue members (`ZRANGEBYSCORE … now`). It sets the slot's bit in `missed_slots`, increments `missed_count`, raises an alert after N consecutive misses, and schedules the next slot.
- The work is proportional to overdue patrols, not to total guards.
- On worker start, rebuild the set from the `patrol_status` rows of on-duty shifts.

**Reads never touch raw logs.**
- Admin screens, the Today Board and reports read `patrol_status` and a Timescale **continuous aggregate** (per site / guard / day).
- Raw `patrol_logs` are read only when someone opens a single shift's details.

**Load estimate.** 60,000 guards on 30-minute patrols ≈ 33 ticks/second, each costing one small insert plus one single-row update. That's comfortable for one Postgres primary. Prove it in the Phase 10 load test.

### 10.6 Admin and client views
- **Today Board** "Patrols" column: "14/16 · 88%". Green at 90% and above, amber at 70–89%, red below 70% (the thresholds are configurable).
- **Shift timeline:** one dot per slot (green on time, amber late, red missed, grey upcoming), drawn from the bitmaps of a single row. Tap a dot to see the time, a map pin, the note and the photo.
- **Patrols page:** completion % by guard, site, client, supervisor and day. An **Issues reported** feed filters by type, and everything can be exported.
- **Guard profile:** a 30-day patrol score trend.
- **Client portal:** patrol completion and the issue log for the client's sites. This is a strong sales feature, because it proves guards actually patrolled.

---

## 11. Salary, daily wage & deductions

### 11.1 Salary input (staff profile → "Pay" section)
- **Fields:**
  - **Monthly salary**: a number field with the tenant's currency shown (e.g. "SLE").
  - **Starts from**: defaults to the start of the current pay period.
  - **Reason for change** (only when editing an existing salary).
  - Optional recurring allowances (transport, food, risk).
- **Live preview as the admin types:** "**Daily wage: SLE 100.00** (3,000 ÷ 30 days)", with a one-line explanation in plain words.
- **History:** a salary change inserts a new `staff_compensation` row (effective_from, amount_minor, currency, created_by, reason). Never overwrite. The pay history is visible on the profile.
- **Bulk import:** the staff CSV/XLSX import accepts a salary column too.

### 11.2 Daily wage calculation (tenant setting `dailyRateMethod`)
- **`FIXED_DAYS`** (default): salary ÷ a fixed number of days (default 30; the admin can set e.g. 26). The daily wage is the same every month, which makes it easiest to understand.
- **`CALENDAR_DAYS`**: salary ÷ the number of days in that month (28–31).
- **`SCHEDULED_SHIFTS`**: salary ÷ the guard's scheduled shifts that month. This is fairest for rotations like 4-on/4-off. The daily wage shows "(estimate)" until the month's roster is final.

**Rules for all methods:**
- Compute in integer minor units, round half-up to the currency's minor unit, and document the rounding.
- **Snapshot** the daily wage and the rules used onto every pay line, so a later settings change never silently changes past months.
- Each scheduled shift counts as one work day. The tenant can make shifts longer than N hours (e.g. 24-hour shifts) count as 2 days.

### 11.3 Automatic deductions & additions
Configured in Settings → Pay rules, with recommended defaults pre-filled:

| Situation | Default | Options |
|---|---|---|
| **Absent** (no clock-in, no approved leave) | Take off 1 daily wage | Extra fixed penalty (default 0) |
| Counted as absent if not clocked in within | 2 hours of shift start | 30 min – whole shift |
| **Approved leave / excused** | No money taken off | Leave type paid or unpaid |
| **Late arrival** | 5 min grace, then per-minute: daily wage ÷ shift minutes × late minutes | None / per-minute / tiered (e.g. 15–59 min = 25%, 60+ min = 50%) |
| **Left early** without approval | Same rule as late | — |
| **Missed patrols** | Off | Fixed amount or % of daily wage per missed patrol, after N free misses per month |
| **Extra shift** (double shift / cover) | Add 1 daily wage × overtime multiplier (default 1.0) | Multiplier, or hourly overtime |
| **Public holiday worked** | Multiplier 1.0 (no extra) | Holiday multiplier; holiday calendar per tenant |
| **Joined or left mid-month** | Pro-rate by days employed | — |
| **Salary advance / loan / uniform / other** | Manual line with reason | Repay in instalments over N months |
| **Bonus / allowance** | Manual or recurring line | — |

- **Waiving:** an admin or payroll user can waive any automatic deduction with a reason. This is stored as a correction; the original is never deleted.
- **Cap:** total deductions can't exceed `maxDeductionPercent` of gross pay (default 100%, so net pay never goes below 0). The payroll screen highlights any guard whose deductions are above a warning level (default 30%).
- **Legal note:** the Settings page shows a short note that labour laws on wage deductions differ by country, and the agency is responsible for choosing lawful rules.

### 11.4 Calculation engine (accurate and low-load)
- **One pure function.** `calculatePay(inputs, rules) → lines` lives in `packages/shared/payroll`. The server runs it as the source of truth, and the admin UI uses it for previews.
- **Tests.** Table-driven tests with known expected totals must cover: 28-, 30- and 31-day months; each daily-rate method; mid-month joining and leaving; a salary change mid-month; double shifts; holidays; leave; the deduction cap; and rounding.
- **Running totals (cheap reads):**
  - When a shift's outcome becomes final (clock-out, absent, leave approved, correction), an outbox event makes the worker update **one row** in `pay_running_totals` for that guard and period. The row holds days worked, absent days, late minutes, missed patrols, money taken off, money added and estimated net pay.
  - The Pay page and the guard's **My Pay** read this single row. Nothing is recalculated on page view.
- **Closing a period:**
  1. Fully recompute the period from source data into `payroll_lines` + `payslips`.
  2. Compare the result with the running totals. Show any mismatch to the admin before they can lock.
  3. Locked periods can't change; later corrections go into the next period as adjustment lines.

### 11.5 Outputs
- **Pay page (per period):**
  - A table with columns: Staff · Monthly salary · Daily wage · Days worked · Absent · Late (min) · Patrols % · Money taken off · Money added · **Pay** · Status.
  - Click a row to open a **calendar view** of that guard's month: green worked, red absent, amber late, blue leave. Each day shows its money effect.
- **Exports:**
  - Payroll export to CSV/XLSX.
  - A configurable **payout sheet** for bank or mobile-money payment uploads.
  - **Payslip PDFs** branded with the agency's logo, shareable by WhatsApp.
- **Guard "My Pay" screen:**
  - Big numbers with icons: "Salary 3,000 · Absent 2 days −200 · Late −35 · Extra shifts +100 · **You get 2,865**".
  - The current month is shown as an estimate, alongside past payslips. 🔊 reads it aloud.
  - An "Ask about my pay" button sends a message to payroll.

---

## 12. Applications

### 12.1 Guard mobile app
Follow Section 5.2 for all of it.

**Install and sign-in**
- **Supported devices:** the lowest Android version the current Expo SDK allows, plus iOS.
- **Login:** phone or badge number + a 4–6 digit PIN.
  - The first login uses an admin-issued activation code (shareable by WhatsApp/SMS), which binds the device.
  - Lock out after repeated wrong PINs. SMS OTP is optional per tenant.

**Home tab**
- Today's site and post, with a **Navigate** button that deep-links to Google Maps.
- A shift countdown.
- **The giant context-aware button:**
  - Grey 📍 "Too far from site — 420 m away".
  - Green "CLOCK IN".
  - Red "CLOCK OUT".
- **The patrol card** (Section 10.3).
- Status chips: GPS accuracy, sync status ("Saved — will send" / "Sent ✓"), battery.

**Other tabs**
- **My Shifts:** the upcoming week as simple day cards, plus open shifts the guard can accept.
- **My Pay:** Section 11.5.
- **Help:** call or WhatsApp the supervisor, replay the tutorial, change language.

**Safety features**
- **SOS:** press and hold for 2 s. It sends the location and an alert, and falls back to SMS when there's no data.
- **Double shifts:** after clock-out from Shift A, the active site switches automatically to Shift B's site.
- **Instructions:** the post's instructions, readable aloud.
- **Wellness check (optional):** e.g. an hourly vibration + sound asking "Are you safe?". If it's unanswered for 5 min, an emergency alert fires.

**Offline and tracking**
- **Offline-first:** every event and patrol is written to a local SQLite queue first, signed, with a UUID. Sync retries with exponential backoff, and the server is idempotent.
- **Background tracking:**
  - Runs as an Android foreground service (type `location`), during shifts only.
  - Polls adaptively: about every 2–3 min when still and about every 30 s when moving.
  - Uploads in batches every 1–5 min.
  - Prefer starting the service while the app is open, which on Android 10+ can work with "While using the app" permission. Check whether expo-location's implementation requires "Allow all the time"; if it does, choose between that and a small custom native module, and record the choice.
  - Battery target: under 15% for a 12-hour shift. Measure it.
- **Battery killers:** onboarding detects the phone's manufacturer and shows picture guides for disabling battery optimization/auto-start (Tecno, Infinix, itel, Xiaomi, Huawei, Samsung, Oppo). Re-check at every clock-in.

**Permissions, updates and distribution**
- **Permissions:** show a picture explainer before every OS permission prompt.
- **Force update:** the API returns a minimum app version, and older apps must update.
- **Distribution:** the Play Store, plus a direct APK link for agencies that sideload or use MDM.

### 12.2 Agency admin web app
Follow Section 5.3 for all of it.

**Operations**
- **Home:** summary cards + the setup checklist.
- **Live Map:**
  - Clustered markers that handle thousands of guards smoothly.
  - Pin colors:
    - Green: on site.
    - Amber: approaching start, low accuracy or tracking lost.
    - Red: outside the boundary after grace, 10+ min late, or SOS.
    - Grey: off duty.
  - Filters by client, site, supervisor and status.
  - Clicking a guard shows their shift timeline and route.
- **Today:** every shift today with its live status and patrol %. For 1,000+ guards, this is often more useful than the map.
- **Alerts:** acknowledge and resolve alerts. **One-tap "Send a replacement"** suggests standby guards, ranked by distance and hours already worked, with no max-hours violations.
- **Patrols:** Section 10.6.

**Manage**
- **Staff:**
  - **Quick-add drawer:** name, phone, badge ID, site, shift window and monthly salary, in under 30 seconds.
  - **Bulk import:** 1,000+ rows from CSV/XLSX as a background job, with preview, per-row errors in plain words, dry-run, and upsert by badge number.
  - Activation codes and device reset.
  - Profile tabs: Details · Pay · Shifts · Patrols · Documents.
- **Sites:**
  - Address search, and drawing a boundary as a polygon or radius on the map.
  - Posts with instructions; patrol settings overrides; checkpoints with QR poster printing.
- **Schedule:**
  - Shift patterns and a week grid per site, with drag-and-drop assignment.
  - **"+ Add second shift"** (double shifts).
  - **Conflict warnings** in plain words: overlaps, too little rest, more than the maximum hours (e.g. 16), and supervisor approval for a second shift where the agency's policy requires it.
  - **Open shifts** broadcast to eligible guards; the first to accept gets the shift. Guards get changes in real time by push.

**Checking and money**
- **Needs checking:** flagged events with the selfie beside the enrolled photo, a map and the reasons. Approving or rejecting is logged.
- **Pay:** Section 11.5. Approved leave is recorded here or on the staff profile.
- **Reports:** attendance, punctuality, absences, patrol completion and coverage gaps by site, client, guard or supervisor, with export.

**Settings and audit**
- **Settings:**
  - Company & branding, Shift rules, Patrols and Pay rules (all editable versions of the wizard).
  - Users & roles, notifications, alert ladders and public holidays.
- **Audit log viewer.**

**Everywhere:** server-side pagination/sort/filter, virtualized tables, inline editing, bulk actions, soft delete with Undo, and CSV export.

### 12.3 Client portal
- **Access:** magic-link or password login, scoped to the client's own sites, read-only.
- **Live view:** "Who is on duty now" per site. A tenant setting controls whether names and photos are shown.
- **History:** attendance and **patrol completion** history, plus the issue log.
- **Daily PDF report** emailed automatically, branded with the agency's logo.

### 12.4 Platform console (for me, the SaaS owner)
- **Tenants:** create, trial, plan, status, suspend/reactivate, usage (active guards, sites, storage, messages) and last activity.
- **Plans:** price per active guard per month, with feature flags such as face match, WhatsApp, client portal, photo/voice patrol notes, retention days and max guards.
- **Billing** goes through a `BillingProvider` interface.
  - v1 is manual invoicing: generate an invoice PDF, record the payment (bank or mobile-money reference) and mark it paid.
  - Dunning: past_due → grace period → suspended.
- **Usage metering:** a daily snapshot of active guards per tenant, which is the billing basis.
- **Support impersonation:** time-limited, reason required, a visible banner, fully audited.
- **Platform health:** ingestion rate, queue depth, error rates and message spend.

### 12.5 Onboarding wizard (new agency, 6 short steps → `tenants.settings`)
Each step is one screen in plain language with pictures. Recommended defaults are pre-selected and marked **Recommended**, with the note "You can change this later in Settings."
1. **Your company:** name, country, timezone, currency, logo.
2. **Your type of work:** static guarding / mobile patrols / event security. Modules the agency doesn't use are hidden.
3. **How strict should checking be?** Standard / Strict / Maximum, each explained with a picture.
4. **Shift & patrol rules:**
   - Late and absent thresholds, and the leave-site grace period.
   - Default patrol interval.
   - Double-shift policy and maximum hours.
5. **Pay rules:** pay period and payday, daily wage method, late and absence rules, overtime and the deduction cap.
6. **Done.** The admin lands on Home with the setup checklist.

---

## 13. Demo & sales tooling
- **Seed script:** creates a demo agency with:
  - About 1,000 guards with salaries.
  - About 150 sites around a city (Freetown coordinates by default; configurable), with posts and checkpoints.
  - A week of rosters.
  - Realistic history: late, absent, flagged, missed patrols and reported issues.
  - One closed pay period with payslips.
- **Simulator CLI (`tools/simulator`):** moves N fake guards in real time to demo the live map, patrols, alerts and pay to prospective customers. Scripted events include guards arriving late, one leaving site, missed patrols, an issue report and an SOS.
- **Load testing:** the same simulator drives the k6 tests with 10k+ simulated guards.

---

## 14. Alerts, escalations & notifications
- **Scheduler:** the worker runs one scheduler per minute, protected by a Redis lock. It finds due shifts via an indexed query and is idempotent and restart-safe. Patrol due times use the sorted set in Section 10.5.
- **Default ladder (configurable):**
  1. T+0, not clocked in: push to the guard.
  2. T+10 min: WhatsApp/SMS to the supervisor, and a red alert with a "Send a replacement" link.
  3. T+30 min: the ops manager/owner.
- **Patrols:** after N consecutive missed patrols, alert the supervisor. Issue reports alert by priority.
- **SOS:** goes immediately to all on-duty supervisors and ops managers, and stays open until acknowledged.
- **Channels:** push, WhatsApp (approved template messages), SMS fallback and email. Each user has a preference and a fallback order. Templates are translatable.
- **Cost control:** a monthly message quota per tenant (from the plan), metering in `notifications_log`, and de-duplication so one incident never sends dozens of messages.

---

## 15. Performance & scale architecture
- **Location ingestion path:**
  1. The app uploads batches of up to 100 points.
  2. The API validates them and pushes them to a Redis Stream, so it can respond fast.
  3. An ingestion worker batch-inserts the points into the hypertable and updates each guard's latest position in Redis.
  4. Throttled updates (at most one per guard per 5 s, as deltas) are published to the tenant's WebSocket room.
- **Live map:** the first load reads latest positions from Redis, not from the pings table.
- **Patrols and pay:** both use single-row summaries (`patrol_status`, `pay_running_totals`) plus continuous aggregates. Pages never count raw rows.
- **Scaling:** the API and worker are stateless and horizontally scalable, with graceful shutdown.
- **Indexes:** `(tenant_id, …)` composites, GIST on boundaries, and time indexes on hypertables. Run `EXPLAIN ANALYZE` on hot queries and record the results in DECISIONS.md.
- **Timescale policies:** compression (after 7 days), retention (per plan) and continuous aggregates for reports.
- **Protection:** rate limiting per IP, per device and per tenant, and idempotency keys on every mobile write endpoint.

---

## 16. Security & privacy
- **Errors:** zod validation at every boundary, and `application/problem+json` errors (RFC 9457). Never send stack traces to clients.
- **Hardening:** helmet, strict CORS, CSRF protection for cookie auth, dependency scanning in CI, least-privilege DB roles, and secrets only via env.
- **Accounts:** TOTP MFA for owner, admin, payroll and platform roles; session list and revocation; PIN/password lockouts.
- **Storage:** private buckets, short-lived presigned URLs, TLS everywhere, and encryption at rest via the provider.
- **Pay data:** salary and pay are restricted by role (Section 6), salary changes and exports are audited, and payslips are only reachable through signed URLs.
- **Location is tracked only during shifts, never off duty.** Enforce this in the app *and* on the server (reject pings without an active shift), and say so on the consent screen.
- **Consent and data rights:** versioned consent (location, photo/biometric, voice notes), per-tenant retention, and the ability to export or delete a guard's personal data on request.
- **Documentation:** `docs/PRIVACY.md` covers what is collected, why, and for how long. Agencies and their clients will ask for it.

---

## 17. Coding conventions
- **TypeScript:** strict; no `any` without a comment explaining why.
- **Shared code:** zod schemas, DTOs and pure calculators (patrol slots, payroll) live in `packages/shared` and are used by the API, admin and mobile apps.
- **Structure:** feature folders in each NestJS module and in Next.js route groups.
- **Text:** all user-facing text goes through i18n, written in plain words (Section 5.1). No hard-coded strings.
- **Dates:** UTC in storage and the API; displayed in the site/tenant timezone.
- **Money:** integer minor units end to end. A lint rule or test should catch float math in payroll code.
- **External services:** every external service (SMS, WhatsApp, email, storage, face match, billing, map tiles, text-to-speech) sits behind an interface with a dev/console implementation.

---

## 18. Phased roadmap (stop after each phase for my approval)

**Phase 0 — Foundation & design system**
- **Build:** the monorepo and tooling; Docker Compose (Postgres + PostGIS + Timescale, Redis, MinIO, Mailpit); env config; shared packages; CI; CLAUDE.md; docs skeletons; health endpoints; logging; the error format.
- **Design system:** `ui-tokens` plus base UI kits for web (shadcn/ui themed) and mobile (NativeWind), with a `/dev/ui` showcase page showing the buttons, status chips, cards, tables and forms.
- *Done when:* `pnpm dev` starts everything, CI is green, PostGIS + Timescale migrations apply to a fresh DB, and I've approved the look of the UI kit.

**Phase 1 — Tenancy, auth, roles, audit, onboarding wizard**
- **Build:** tenants, users, roles and the permission matrix; RLS everywhere; tenant context; admin auth + MFA; guard PIN auth + activation codes; platform super-admin bootstrap; the audit log; the 6-step wizard; Settings shells.
- *Done when:* the isolation suite passes for every table, and a new agency can be created, complete the wizard and invite an admin.

**Phase 2 — Sites, staff (with salary), scheduling, patrol settings**
- **Build:**
  - Clients, and sites with boundary drawing.
  - Posts + instructions, checkpoints + QR posters.
  - Staff CRUD, quick-add and bulk import (1,000 rows, including salary).
  - The **Pay section with live daily-wage preview** and salary history.
  - Shift patterns → shifts, assignments, double shifts, conflict warnings and open shifts.
  - Patrol settings (tenant/site/post).
- *Done when:* I can import 1,000 guards with salaries from CSV, draw 10 sites, set patrol intervals and generate a week's roster in minutes.

**Phase 3 — Guard app core**
- **Build:**
  - Language picker, picture tutorial and read-aloud.
  - Activation and device binding (keypair), and the permission explainers.
  - The Home screen with the giant button.
  - Clock in/out with selfie + liveness.
  - The offline queue + sync with time anchors.
  - SOS, Help, My Shifts, force update, and EAS build instructions in RUNBOOK.
- *Done when:* on a real low-end Android phone, a guard can clock in/out at a test site, including in airplane mode (it syncs later with the correct time), and the first guard usability test (Section 5.4) is recorded.

**Phase 4 — Verification engine**
- **Build:** server-side boundary checks; mock/integrity and signature verification; scoring + reasons; append-only events with triggers; the "Needs checking" queue; corrections.
- *Done when:* tests cover every cheating vector (mock location, wrong device, tampered clock, outside the boundary, QR-only, offline) with the expected accept/flag/reject result.

**Phase 5 — Patrols**
- **Build:**
  - The shared slot calculator, and `patrol_status` with atomic bit updates.
  - The `patrol_logs` hypertable + continuous aggregate.
  - Guard patrol card, local reminders, quick-report chips, optional note/photo/voice, and checkpoint mode.
  - Server validation, Redis missed-patrol detection and patrol alerts.
  - Admin views: the Today column, shift timeline dots, the Patrols page and the issues feed.
- *Done when:*
  - Tests prove a patrol can't be ticked outside the site, twice for the same slot, or outside a slot window.
  - Missed patrols are detected on time.
  - The simulator runs 1,000 guards patrolling with correct counts.

**Phase 6 — Live tracking & operations**
- **Build:** foreground-service tracking, batched pings and the ingestion worker; hypertable policies; latest positions in Redis; WebSockets; the Live Map with clusters and colors; zone exit/return with grace; tracking-lost detection; OEM battery guides; random presence checks; the seed script + simulator.
- *Done when:* 1,000 simulated guards move smoothly on the map with under 5 s latency.

**Phase 7 — Alerts, escalations, notifications**
- **Build:** the minute scheduler and escalation ladders; the Alerts page and "Send a replacement"; SOS and wellness checks; push/WhatsApp/SMS/email providers (dev console providers + one real adapter each); quotas; de-duplication.
- *Done when:* the simulator's late, absent, missed-patrol and SOS scenarios each trigger the correct ladder exactly once.

**Phase 8 — Pay engine, payslips, reports, client portal**
- **Build:**
  - `calculatePay`, all deduction/addition rules, leave and holidays, and manual adjustments with instalments.
  - The outbox → `pay_running_totals` flow.
  - Period close with reconciliation, and period locking.
  - The Pay page with the calendar breakdown.
  - Exports + payout sheet, payslip PDFs and the guard's My Pay.
  - Reports, the client portal and the daily PDF emails.
- *Done when:*
  - The table-driven payroll tests pass, with exact expected totals.
  - The running totals match the full recompute for the seeded month.
  - A guard can read and hear their pay in the app.

**Phase 9 — SaaS business layer**
- **Build:** plans, feature flags and limits; usage metering; manual invoicing and payments; dunning and suspension; the platform console; impersonation; platform health.
- *Done when:* I can create a tenant on a trial, convert it to paid, see its usage, invoice it, and suspend/reactivate it.

**Phase 10 — Hardening, usability & scale proof**
- **Build:**
  - k6 load tests at the Section 3 targets (including patrol ticks), with results in `docs/LOAD_TEST.md`.
  - Query tuning, a security review checklist and a backup/restore drill.
  - The production Docker setup and RUNBOOK.
  - The optional hash chain and PRIVACY.md.
  - A final usability round with guards and admins.
- *Done when:* the targets are met or the gaps are documented with a plan, and the usability tests pass.

---

## 19. Definition of done (every phase)
- Lint, typecheck and all tests pass; new logic has tests; the tenant isolation suite passes.
- Migrations apply cleanly to a fresh database.
- New screens follow Section 5: plain words, icon + color + text, big touch targets, translated strings, empty states, and loading and error states.
- There are no unlabelled stubs or TODOs in critical paths: auth, tenancy, verification, patrols, payroll and billing.
- `CLAUDE.md`, `docs/PROGRESS.md` and `docs/DECISIONS.md` are updated.
- I get a plain-language summary and a manual test checklist.

---

## 20. Start now
Read this entire document. Then:
1. If work has already started from v1 of this spec, read the changelog at the top. Tell me what changes for the phases already built, and propose how to fold the changes in.
2. List up to 5 questions, only if they truly block the next phase or would be expensive to change later.
3. Present the plan for the next phase.
4. Wait for my approval before writing any code.
