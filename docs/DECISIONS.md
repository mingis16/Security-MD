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
