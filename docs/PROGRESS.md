# Progress — hand-off note

**Current phase:** 0 · Foundation & design system — **built, awaiting founder approval of the UI kit.**
**Next phase:** 1 · Tenancy, auth, roles, audit, onboarding wizard. Do not start without explicit OK.

## Phase 0 — done

- **Monorepo**
  - pnpm 12 workspaces + Turborepo, TypeScript 6.0 strict.
  - Shared ESLint 10 / Prettier / tsconfig in `packages/config`.
  - Husky + lint-staged.
- **Dev services:** `infra/docker/docker-compose.yml` runs Postgres 17 + PostGIS + TimescaleDB (`timescaledb-ha`), Redis 8, MinIO (private bucket created automatically) and Mailpit.
  - `initdb` creates three least-privilege roles (DECISIONS D-005).
- **`packages/db`**
  - Drizzle client and `withTenant()`, which runs `SET LOCAL app.tenant_id` in a transaction.
  - UUID v7 `newId()`.
  - Foundation migration: extensions plus the `app.*` helpers (RLS policy, append-only trigger, updated_at trigger) and default grants.
  - Testcontainers integration suite proves: fresh-DB migration; PostGIS distance; Timescale hypertable; RLS blocks cross-tenant SELECT/INSERT/UPDATE/DELETE; app role is not superuser and has no BYPASSRLS; append-only blocks UPDATE/DELETE; re-running migrations is a no-op.
- **`packages/shared`**
  - Domain enums.
  - RFC 9457 problem format with plain-words titles; zod → plain-words field errors.
  - Integer money helpers (`parseMoney`, `divRoundHalfUp`, `formatMoney`).
  - i18n (English, with the §5.1 glossary) and patrol/payroll module boundaries.
  - Lint rule + test banning float maths in money/payroll code.
- **`packages/ui-tokens`**
  - Single source of design tokens: fixed status colours (green / amber / red / grey) that branding can't override, 8-pt grid, type scale and guard-app sizes.
  - Generates Tailwind v4 CSS (admin) and a NativeWind preset (guard).
  - WCAG AA contrast is unit-tested.
- **`apps/api`**
  - NestJS 12 + Fastify; pino JSON logs with request_id and tenant_id; X-Request-Id; helmet; CORS.
  - Global problem+json filter: no stack traces.
  - `/health` (liveness) and `/ready` (DB + Redis, 503 when down); OpenAPI at `/docs`.
  - Dev-only error demo routes.
  - Supertest e2e suite.
- **`apps/worker`:** NestJS standalone + BullMQ, idempotent per-minute heartbeat scheduler, graceful shutdown.
- **`apps/admin`** (Next.js 16)
  - Inter, Tailwind v4 themed from tokens, next-intl, light/dark mode.
  - Route groups: `(agency)` with the §5.3 grouped sidebar plus phone bottom nav; `(client)` at `/portal`; `(platform)` at `/platform`.
  - Agency Home shell with summary cards and the setup checklist.
  - **`/dev/ui` design kit:** buttons, status chips, summary cards, a virtualized 5,000-row table (TanStack Table v9 + Virtual), a form with plain-words inline errors, a "?" help tip, a live daily-wage preview, an empty state and skeletons.
  - Vitest + Playwright specs.
- **`apps/guard`** (Expo SDK 58)
  - expo-router, NativeWind on the shared tokens, i18next on the shared copy.
  - Kit screen: giant clock button (too far / CLOCK IN / CLOCK OUT), patrol card with progress ring and four button states, status chips, 64 dp buttons, a hold-2-seconds SOS button, a 🔊 read-aloud button (expo-speech) and a 4-tab bar preview.
  - Haptic feedback on every press.
  - jest-expo tests.
- **CI:** GitHub Actions runs format, lint, typecheck, unit tests and build; DB integration tests (mandatory); and `pnpm audit`.
- **Docs:** CLAUDE.md, DECISIONS (D-001 … D-010), RUNBOOK, and skeletons for PRIVACY, LOAD_TEST and UX_TEST.

## Stubs (STUB-labelled, visible in UI/logs)

| Stub                                   | Where                                            | Real work in   |
| -------------------------------------- | ------------------------------------------------ | -------------- |
| Demo seed                              | `pnpm db:seed` → `packages/db/scripts/seed.ts`   | Phase 6        |
| Simulator                              | `pnpm simulate` → `tools/simulator`              | Phase 6        |
| Telemetry exporters (OTel/Sentry)      | `apps/api/src/telemetry.ts` logs STUB if env set | Phase 10       |
| Admin Home numbers ("—") + banner      | `(agency)/home`                                  | Phases 3–7     |
| Client portal / platform console pages | placeholders with STUB banner                    | Phases 8 / 1+9 |
| Guard kit screen (no server calls)     | `apps/guard/app/index.tsx`                       | Phase 3        |

## Known issues / environment

- See the "Verification status" section below for what was actually run on the dev machine.

## Next (Phase 1 plan to be proposed)

Tenants, users, roles and the permission matrix; RLS on every table, and the isolation suite for every table; admin auth + TOTP MFA; guard PIN + activation codes; super-admin bootstrap; audit log; the 6-step wizard; Settings shells.
