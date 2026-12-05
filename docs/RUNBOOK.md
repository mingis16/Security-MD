# Runbook

How to set up, run and operate the platform. It grows each phase.

## 1. Developer machine (Windows)

**Requirements**

- Node 24 (see `.nvmrc`).
- pnpm 12 (`npm i -g pnpm`).
- Git.
- Docker Desktop with WSL2.

**Docker Desktop on Windows**

- It needs Windows 11 version 22H2 or newer. Check with `winver`.
- If your build is older (e.g. 21H2 / build 22000), update via **Settings → Windows Update**. This needs about 20 GB of free disk space and a restart.
- Then install Docker Desktop with `winget install Docker.DockerDesktop`, which needs an administrator prompt, and restart.
- Docker plus the images used here need about 6 GB of disk.

**First run**

```bash
cp .env.example .env
pnpm install
pnpm dev:services        # Postgres+PostGIS+Timescale, Redis, MinIO, Mailpit
pnpm db:migrate
pnpm dev                 # api http://localhost:4000 · admin http://localhost:3000
```

**First platform admin (once per environment)**

```bash
pnpm --filter @guardops/api platform:bootstrap -- --email you@example.com --name "Your Name"
```

It prints a one-time password. Sign in at `/platform/login`; MFA setup is required on first sign-in. The script refuses to run if a super admin already exists.

**Where the repo lives:** keep it out of browser-cache folders (`INetCache`) and OneDrive-synced folders. We use `C:\Users\USER\Projects\Security-MD`.

**Local service UIs**

| Service             | URL                                                        |
| ------------------- | ---------------------------------------------------------- |
| API docs (OpenAPI)  | http://localhost:4000/docs                                 |
| Health / readiness  | http://localhost:4000/health · http://localhost:4000/ready |
| Design kit          | http://localhost:3000/dev/ui                               |
| Mailpit (dev email) | http://localhost:8025                                      |
| MinIO console       | http://localhost:9001 (minioadmin / minioadmin)            |

**Reset the dev database:** `pnpm dev:services:down` then `docker volume rm guardops_pgdata`.

## 2. Guard app

- **Phase 0 (Expo Go):** run `pnpm --filter @guardops/guard dev`, then scan the QR code with the Expo Go app. The phone and PC must be on the same Wi-Fi network. If they aren't, use `npx expo start --tunnel`.
- **From Phase 3 the app needs a real build.** It has its own native part (`apps/guard/modules/guard-device`: hardware signing key, phone timer, face check). Expo Go does not have it, so in Expo Go the app stops at "This app copy is missing its security part". Builds run in the cloud on EAS; no Android Studio is needed on the PC.

### 2.1 One-time setup

1. Make a free account at expo.dev (the founder's own account).
2. On the PC: `npm i -g eas-cli`, then `eas login`.
3. In `apps/guard`: `eas init`. It prints a project id. Paste it into `apps/guard/app.config.ts` (`EAS_PROJECT_ID`, replacing `process.env.EAS_PROJECT_ID || undefined` with the id in quotes) and commit. It is not a secret; cloud builds need it in the repo.
4. In `apps/guard/eas.json`, change `EXPO_PUBLIC_API_URL` in the `pilot` and `production` profiles from `https://api.example.invalid` to the real API address (it must be **https** for a real phone). It is baked into the app at build time.

### 2.2 Builds

| Profile       | Command (run in `apps/guard`)                        | What you get                                                                       | Use it for                                         |
| ------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------- |
| `development` | `eas build --profile development --platform android` | APK with the dev menu; loads JS from your PC (`pnpm --filter @guardops/guard dev`) | Changing the app                                   |
| `pilot`       | `eas build --profile pilot --platform android`       | Normal APK, about 25–35 MB (check on the build page)                               | The 5-guard test and agencies that install by link |
| `production`  | `eas build --profile production --platform android`  | AAB for the Play Store                                                             | Later                                              |

- The build page gives a link and a QR code. Open it on the phone and install. Android asks to allow "install unknown apps" for the browser once.
- The development profile talks to `http://10.0.2.2:4000` (the Android emulator's address for the PC). For a real phone on the same Wi-Fi, build with the PC's LAN address instead, e.g. `EXPO_PUBLIC_API_URL=http://192.168.1.20:4000` in the `development` profile. Windows Firewall must allow port 4000.
- Before each pilot/production build, raise `version` (e.g. 1.0.1) **and** `android.versionCode` (+1) in `app.config.ts`. Android refuses to install a lower versionCode over a higher one.
- The admin "Send the app" message uses `NEXT_PUBLIC_GUARD_APP_URL`. Set it to the pilot APK link (or Play Store link later) and rebuild the admin app. Until then the message shows a STUB link.

### 2.3 Forcing an update

- Set `MIN_GUARD_APP_VERSION` on the API (e.g. `1.0.1`). Older apps get "Please update the app" on their next call, with a button to `EXPO_PUBLIC_UPDATE_URL` (baked in at build time; defaults to the Play Store page). Missing version counts as 0.0.0.
- Clock-ins already saved on the phone stay saved; they send once the guard has the new app.

### 2.4 Test on the real phone (Phase 3 "done when")

1. Activate: admin → guard profile → **Send the app** → **Make a code**. Type the 8 numbers in the app, set a PIN, agree to photos, allow location and camera.
2. Clock in at the site with signal. The admin profile → **Clock-ins** shows it with the photo; the schedule cell shows **On duty**.
3. Turn on airplane mode, clock out, wait a few minutes, turn airplane mode off. The app says "All sent ✓"; the clock-out shows "Sent later (no signal)" and "Time checked".
4. Write the session in `docs/UX_TEST.md`.

## 3. Production

- **Start:** one VPS running Docker Compose, with nightly `pg_dump` backups to object storage.
- **Scale path:**
  - Managed Postgres with TimescaleDB.
  - N stateless api/worker replicas behind a load balancer.
  - Managed Redis.
- Documented fully in Phase 10, including `docker-compose.prod.example.yml` and the backup/restore drill.

### Database roles

The `infra/docker/initdb/01-roles.sh` script creates these in dev. In production, create them once as a superuser, with strong passwords from your secret store.

| Role                | Used by                             | Notes                                         |
| ------------------- | ----------------------------------- | --------------------------------------------- |
| `guardops_migrator` | `pnpm db:migrate` only              | Owns the schema                               |
| `guardops_app`      | API, worker (tenant scope)          | `NOSUPERUSER NOBYPASSRLS`. RLS always applies |
| `guardops_platform` | Platform console, cross-tenant jobs | `BYPASSRLS`. Every use is audit-logged        |

Extensions are created by a superuser before the first migration: `postgis`, `timescaledb`, `pgcrypto` and (from Phase 2) `btree_gist`. `btree_gist` is a trusted extension, so the migration can also create it when the migrator owns the database.

### Auth secrets (production)

- `AUTH_JWT_SECRET` and `AUTH_DATA_KEY`: 32+ random characters each, and different from each other. The API refuses to start in production with the dev values.
- `AUTH_DATA_KEY` encrypts MFA secrets and keys the sign-in lookup table. **Rotating it logs out everyone and breaks MFA enrolment**, so plan a migration first.
- Serve the admin app and the API over HTTPS. `COOKIE_SECURE` defaults to on in production; set `COOKIE_DOMAIN` when they live on sibling sub-domains.

### File storage (Phase 2)

- Set `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` for any S3-compatible service (S3, Cloudflare R2, MinIO). The bucket must be **private**; files are only shown through 1-hour signed links.
- Without `S3_ENDPOINT`, production starts with uploads switched off (`STORAGE_PROVIDER=none`): logo and spreadsheet uploads say "File uploads are not set up yet" and the API logs a warning (DECISIONS D-027).

### Background jobs (Phase 2)

- The worker must run for **staff imports** (queue `imports`) and the **nightly roster top-up** (queue `roster`, 01:15 UTC, keeps every pattern 4 weeks ahead). Both use Redis with the key prefix `guardops`.
- If imports sit at "Importing… 0 of N", the worker is not running or cannot reach Redis. Start it, and the queued job continues.
- The top-up scan uses the platform role and writes `roster.nightly_top_up_scan` to `platform_audit_logs`; each company gets `schedule.roster_topped_up` in its own activity log. A failing company is logged and the others still run.

### Maps and address search (Phase 2)

- `NEXT_PUBLIC_MAP_STYLE_URL` (admin) picks the map tiles. The default is OpenFreeMap (OSM data, no key). It is read at build time, so rebuild the admin app after changing it.
- `GEOCODER=nominatim` turns on address search through OpenStreetMap Nominatim (max 1 request a second, fine for a pilot). For real volume, use a paid geocoder behind the same interface (`apps/api/src/geo/geocoder.ts`). `GEOCODER=none` hides search; people move the map by hand.

### Guard clock-ins and face photos (Phase 3)

- Phones upload face photos straight to the bucket through 10-minute signed upload links (max 300 KB, SHA-256 checked). The bucket therefore needs **CORS-free PUT** (S3/R2/MinIO accept signed PUTs from apps without CORS; browsers are not involved).
- The **worker** needs the same `S3_*` settings as the API. It stamps every photo (name, badge, time, site; the phone's metadata is removed) and deletes the raw upload. It also deletes photos older than the company's "Keep face photos" setting (default 90 days) every night at 02:45 UTC.
- The worker server must have a **font** installed for the stamp text, e.g. `apt-get install fonts-dejavu-core` (Debian/Ubuntu) or `apk add font-dejavu` (Alpine). Without one, the stamp band shows empty boxes.
- An SOS sends a push (console STUB until Phase 7) to owners, admins, ops managers and the site's supervisors, and shows a red card on the admin Home for 24 hours.
- Server checks are a STUB until Phase 4 (DECISIONS D-030): a fake-GPS app, a wrong signature or an unlinked phone are refused; everything else unclear is saved and marked **Check**.
