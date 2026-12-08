# CLAUDE.md — GuardOps (codename)

Multi-tenant SaaS for private security agencies. It proves guards show up on time, patrol and stay on site, then pays them fairly from that proof. The full brief is in [docs/SPEC.md](docs/SPEC.md); it is the source of truth.

**Start every session by reading [docs/PROGRESS.md](docs/PROGRESS.md)** (current phase, what's done and what's next), then the spec sections for the current phase.

## Working agreement (summary of SPEC §1)

- Build in phases (SPEC §18). **Never start the next phase without the founder's explicit OK.**
- Each phase starts with a short plan (modules, files, migrations, decisions, risks). Wait for approval before coding.
- Each phase ends with `pnpm lint && pnpm typecheck && pnpm test` (and `pnpm test:integration` where Docker is available). Never weaken or delete tests. Then update PROGRESS.md, write a plain-language summary and a manual test checklist, and stop.
- When the spec is ambiguous, pick the simplest option that meets the scale targets and log it in [docs/DECISIONS.md](docs/DECISIONS.md). Ask only about expensive-to-reverse choices: data model, auth, money, privacy.
- Stubs are named `STUB`, visible in the UI and logs, and listed in PROGRESS.md. Never fake functionality silently.
- Commit in small working increments. Never commit secrets; keep `.env.example` current.

**Repo location:** `C:\Users\USER\Projects\Security-MD`. The original folder under `INetCache` was wiped by Windows (DECISIONS D-020).

## Layout

```
apps/api       NestJS 12 + Fastify — REST /v1, OpenAPI at /docs, health at /health and /ready
apps/worker    NestJS standalone — BullMQ processors and schedulers
apps/admin     Next.js 16 App Router — route groups (agency) · (client) · (platform); /dev/ui design kit
apps/guard     Expo SDK 58 + expo-router + NativeWind — guard mobile app
packages/shared     zod schemas, enums, RFC 9457 problem format, money (bigint), i18n, patrol/payroll calculators
packages/ui-tokens  design tokens → Tailwind v4 CSS (admin) + NativeWind preset (guard)
packages/db         Drizzle ORM + SQL migrations (RLS, triggers, PostGIS, Timescale)
packages/config     shared eslint / tsconfig / prettier
infra/docker        docker-compose for dev services; initdb creates least-privilege DB roles
tools/simulator     guard simulator: patrol planner + live mode (simulated phones)
```

## Commands

| What                                                                   | Command                                                                      |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Install                                                                | `pnpm install`                                                               |
| Start dev services (Postgres+PostGIS+Timescale, Redis, MinIO, Mailpit) | `pnpm dev:services`                                                          |
| Apply migrations                                                       | `pnpm db:migrate`                                                            |
| Seed demo data                                                         | `pnpm db:seed` (demo company + `.sim/` phone keys)                           |
| Run everything in dev                                                  | `pnpm dev` (api :4000, admin :3000, worker, Expo)                            |
| Guard app only                                                         | `pnpm --filter @guardops/guard dev` (needs an EAS dev build on the phone)    |
| Lint / typecheck / unit tests                                          | `pnpm lint` · `pnpm typecheck` · `pnpm test`                                 |
| DB integration tests (needs Docker)                                    | `pnpm test:integration`                                                      |
| Admin e2e (Playwright)                                                 | `pnpm --filter @guardops/admin test:e2e`                                     |
| Regenerate token CSS after editing tokens                              | `pnpm tokens:build`                                                          |
| Simulator                                                              | `pnpm simulate live --guards 50` (API with `RATE_LIMITS=off`) · `patrols`    |
| First platform super admin                                             | `pnpm --filter @guardops/api platform:bootstrap -- --email … --name "…"`     |
| Load tests (5,000-guard seed, API with `RATE_LIMITS=off`)              | `k6 run infra/k6/guards.js` · `k6 run infra/k6/admin.js` (docs/LOAD_TEST.md) |
| Production (on the server)                                             | RUNBOOK §4: `docker compose -f infra/docker/docker-compose.prod.yml …`       |

## Conventions (SPEC §17 plus our decisions)

- **TypeScript strict** everywhere. No `any` without an eslint-disable comment that says why. TypeScript is pinned to 6.0.x (see DECISIONS D-003).
- **Tenancy:** every tenant table has `tenant_id uuid not null`, indexes lead with `tenant_id`, and RLS is applied with `call app.enable_tenant_rls('<table>')`. Request code reaches tenant data **only** through `withTenant(db, tenantId, tx => …)`. Cross-tenant code uses `DATABASE_PLATFORM_URL`, and every use is audit-logged.
- **Append-only tables** use `call app.make_append_only('<table>')`. Editable tables use `call app.track_updated_at('<table>')`.
- **IDs** are UUID v7 from `newId()` (packages/db). **Times** are UTC in storage and the API.
- **Money** is `bigint` minor units plus an ISO currency code. Use the helpers in `packages/shared/src/money`. ESLint and a test ban float maths in `money/` and `payroll/`.
- **Errors:** throw `AppProblem(code)` or a zod error. The global filter returns RFC 9457 `application/problem+json`, never stack traces.
- **Logs:** pino JSON with `request_id` and `tenant_id`.
- **UI copy:** all user-facing text goes through i18n (`packages/shared/src/i18n/locales/en.json` and each app's `messages/en.json`), written in plain words at primary-school level. Use the glossary terms (tenant → "Company", geofence → "Site boundary", and so on; see SPEC §5.1).
- **UI rules:** every action has an icon, a colour and 1–3 words. Status colours are fixed (green ok · amber warn · red danger · grey idle) and branding cannot override them. Never rely on colour alone.
- **Guard app:** buttons ≥ 64 dp, text ≥ 18 sp, key numbers ≥ 28 sp, 🔊 read-aloud on every screen.
- **External services** sit behind an interface with a console/dev implementation.
- **pnpm 12** reads settings from `pnpm-workspace.yaml`, not `.npmrc`: `nodeLinker: hoisted` (React Native needs a flat `node_modules`) and `allowBuilds` (approved install scripts).
- **API and worker are ES modules** (`"type": "module"`, TS `NodeNext`), so relative imports end in `.js`. NestJS injection needs real (non-type) imports for injected classes; ESLint is configured for decorator metadata.
- **Auth in code:** every API route needs sign-in unless marked `@Public()`. Use `@Requires(...permissions)` (matrix in `packages/shared/src/permissions.ts`) and `@ForKind("tenant" | "platform")`. Tenant data goes through `TenantDb.run(tenantId, tx => …)` and is audited with `AuditService.record(tx, …)` in the same transaction. Cross-tenant access goes only through `PlatformDb.run(auditInfo, tx => …)`.
- **Site scoping (Phase 2):** SUPERVISOR and CLIENT_VIEWER see only their sites. Every list or read of sites, shifts or staff must go through `SiteScope` (`siteCondition`, `assertSite`, `staffCondition`); `null` from `siteIds()` means "not scoped" and `[]` means "sees nothing" (D-026).
- **Files** go through the `Storage` interface with keys from `tenantKey(tenantId, …)`. Never accept a storage key from the browser.
- **Roster maths** (`expandRoster`, `checkConflicts`, `resolvePatrolSettings`, `payroll.dailyWage`) live in `packages/shared` and are used by both the API and the UI, so previews match what is saved.
- **Guard events (Phase 3):** the payload format, trusted-time maths and distance-to-boundary live in `packages/shared/src/attendance.ts`, used by the API and the app. The server verifies the signature over the **exact payload string** it received — never re-serialise it before checking. `attendance_events` is append-only: corrections in Phase 4 are new rows, never updates.
- **Guard app code:** native calls go only through `apps/guard/modules/guard-device/index.ts` (`isAvailable` is false in Expo Go/Jest). Everything a guard sends goes into the SQLite outbox first (`src/lib/outbox.ts`) and the `SyncEngine` delivers it; never call the clock API directly from a screen. Every guard string needs en, fr and kri (Krio is a DRAFT until reviewed, D-037).
- **Verification (Phase 4):** accept / flag / refuse comes only from `verdictFor()` and the reason lists in `packages/shared/src/attendance.ts`; final clock times come only from `effectiveAttendance()` (`effective-attendance.ts`) — payroll and reports must call it, never read raw events. Reviews and fixes are new rows (`attendance_reviews`, `attendance_overrides`); after writing one, call `CorrectionsService.recompute()`. Add a row to the cheating matrix in `apps/api/test/phase4.int.test.ts` for any new rule.
- **Patrols (Phase 5):** round times, windows and the counting range come only from `packages/shared/src/patrol/index.ts` (`slotDue`, `slotWindow`, `slotAt`, `countingRange`); the accept / flag / refuse for a patrol from `patrolVerdictFor()`. `patrol_logs` is append-only; `patrol_shifts` holds the counters and is rebuilt from the logs, so change counters only in `PatrolsService.ingestTick` / `sync` and the worker's `processDuePatrols`. Any new rule needs a case in `apps/api/test/phase5.int.test.ts`, and the 1,000-guard simulation (`phase5-simulator.int.test.ts`) must still match exactly.
- **Live tracking (Phase 6):** the keep-a-point rule, point dating, inside / outside / unsure and the zone state machine live only in `packages/shared/src/tracking.ts` (`keepPoint`, `pingTime`, `classifyPoint`), used by the phone, API and worker. The API never writes points: it checks, de-duplicates and `XADD`s to `guardops:pings`. Only the worker's `ingestPingBatches` (`packages/db/src/jobs/tracking.ts`) writes `location_pings` and moves the zone in `shift_presence` from points — keep its summary update a single bulk statement (it carries the 1,000-guard latency). The API's `TrackingService.sync` only makes the `shift_presence` row follow the clock times (clock-in, clock-out, corrections), and `answerPresence` records presence-check answers. Live-map pushes go through `LivePublisher` / `LiveHub` (rooms from `liveRooms`); never emit to a room without the company id in it. Location is recorded only during a clocked-in shift (D-070): any new path that stores points must refuse them outside the shift. The phone side is `apps/guard/src/lib/tracking.ts` (pure, tested) wired in `tracking-task.ts`; the task must stay registered from `apps/guard/index.ts`. Never add `ACCESS_BACKGROUND_LOCATION` (D-061). `live-pipeline.int.test.ts` must keep p95 < 5 s for 1,000 guards.
- **Alerts (Phase 7):** a new `alerts` row starts `open` with `next_step_at` defaulting to now, which is what puts it on its ladder — never write `next_step_at = NULL` on insert. Use the helpers in `packages/db/src/jobs/alerts.ts` where they exist (`raiseSos`, `raiseFakeGps`, `detectAttendanceAlerts`, `detectWellness`), close alerts with `closeAlerts`, and never write `notifications_log` rows outside `queueNotifications` / `queueGuardPush` / `queueTestMessage`. Who is told and when comes only from the company's ladders (`settings.alerts`, defaults in `packages/shared/src/alerts.ts`); channel choice only from `planChannels` / `channelAvailability`. Moving a step and writing its `notifications_log` rows must stay in **one transaction**, and sending happens **after commit** (worker `Notifier`); every row needs a unique dedup key. The scheduler loop is `runSchedulerTick` (shared by the worker and `tools/simulator` ladders mode) — change it there, and `simulator-ladders.int.test.ts` must still show every ladder firing exactly once. SOS and `wellness_missed` are emergencies: they ignore the message allowance and repeat until acknowledged. Paid channels (WhatsApp, SMS) count against `tenants.message_quota_monthly`. A `console` provider must never count as available in production. The WhatsApp webhook must verify `X-Hub-Signature-256` over the raw body. Guard-side pushes are `QueuedPushNotifier` → worker; guard strings need en/fr/kri.
- **Pay (Phase 8):** a guard's month is worked out only by `payroll.calculatePay` (packages/shared, pure, bigint, each line rounded half-up on its own) fed by `computeGuardMonths` in `packages/db/src/jobs/pay.ts` — running totals, the month close, previews, corrections and the seed all use it, so never compute pay anywhere else. How a booking counts for pay is `shiftStatus()` there (D-089). Anything new that changes pay must mark `pay_dirty` (add a trigger in a migration like `0008_pay.sql`). Payslips and `payroll_lines` are append-only; a **locked month never changes** — changes become one automatic `correction` adjustment in the next open month (`correctLockedMonth`). Close a month only through `lockPeriod` (advisory lock, payday check). Payout account numbers are pay data (`pay.*` only; never in a guard's own view). PDFs come from `packages/db/src/pdf.ts` (pdfkit, Helvetica, English). Exports go through `buildExport` (BOM + formula-injection guard).
- **Client portal (Phase 8):** CLIENT_VIEWER sees only their client's sites (`users.client_id` → `SiteScope`), never pay, live locations or phone numbers. Show a clock-in photo only when the portal setting allows it **and** the guard's `photo_consent_version >= PHOTO_CONSENT_CLIENTS_VERSION`. The daily report never contains photos. Changing the face-photo wording means bumping `PHOTO_CONSENT_VERSION` (guards are asked again on Home).
- **Billing (Phase 9):** a company's plan is read only through `currentTenantPlan` / `loadEffectivePlan` (plan + per-company exceptions). Refuse things a plan doesn't include with the helpers in `apps/api/src/billing/plan-gate.ts` (`requireFeature`, `assertGuardRoom`, `assertPhotoRetention` → `PLAN_LIMIT` with plain words); never delete or switch off what a company already has when its plan shrinks. Invoice maths is `guardsCharge` (shared) inside `generateDraftInvoice`; status changes for late payment only via `dunningAction` / `applyDunning` (packages/db `jobs/billing.ts`). `suspended_for = 'nonpayment'` keeps guards working (auth guard `guardMayWork`); `'manual'` blocks them. Billing emails are queued in `notifications_log` inside the change and sent after commit (`queueOwnerMails` → `markMailSent`). Online payments are a STUB behind `BillingProvider`.
- **Support view (Phase 9):** an access token with an `imp` claim is read-only; a write route that must work in it needs `@AllowWhenImpersonating()` (only logout / end today). The auth guard logs every request in it to the platform audit log — don't bypass `supportView()`.
- **Personal data (Phase 10, D-119):** a guard's data copy and erasure live only in `apps/api/src/staff/privacy.service.ts`. A new table or file that holds guard personal data must be added to **both** `exportData` and `erase` (and to docs/PRIVACY.md). Pay records, payslips, attendance events and the activity log are kept on erasure; the user row stays with `erased_at` set and can never be restored.
- **Errors and messages (Phase 10):** log real errors at level `error` with `{ err, tenantId }` — the pino hook (`pinoErrorHook`) sends them to Sentry when `SENTRY_DSN` is set; never put names, phone numbers or request bodies in an error log. New SMS / WhatsApp companies are plain-`fetch` senders in `apps/worker/src/notify/senders.ts` that return `{ ok, permanent }` (permanent = go to the next channel now), with tests using `fakeFetch`.
- **Integrity seals (Phase 10, D-116):** changing the columns hashed by `sealDay` breaks the chain for old days — add a seal format version instead.
- **New tenant table checklist:** `tenant_id uuid not null`, `call app.enable_tenant_rls(...)`, indexes lead with `tenant_id`, and a fixture in `packages/db/test/isolation.int.test.ts` (the suite fails without one).

## Environment notes

- Windows dev machine. Docker Desktop needs Windows 11 22H2 or newer, plus WSL2. Without Docker, unit tests run but DB integration tests skip locally. In CI they are mandatory.
- The guard app needs EAS builds from Phase 3 (native module: hardware key, boot clock, ML Kit face check). Expo Go shows "missing its security part". Build steps: RUNBOOK §2. The Android SDK is being installed on the dev PC (`C:\Users\USER\Tools\install-android.ps1`, log `android-install.log`; slow line). Until it prints DONE, the Kotlin code only compiles on EAS; after that, RUNBOOK §2.5 builds a local test APK. Swift only compiles on EAS.
