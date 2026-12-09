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

**Demo data and simulated guards (Phase 6)**

```bash
pnpm db:seed                         # demo company: ~1,000 guards, 150 Freetown sites, rosters
# in .env: RATE_LIMITS=off (development only), then restart `pnpm dev`
pnpm simulate live --guards 200      # phones sign in, clock in and move; Ctrl+C stops
pnpm simulate live --guards 200 --clock-out --minutes 30
```

- `db:seed` prints the demo owner's email and password and the guards' PIN. Options: `--guards`, `--sites`, `--slug`, `--days-back`, `--days-ahead`. It refuses to run twice for the same `--slug` (use a new one, or reset the database) and never runs with `NODE_ENV=production`.
- The demo phones' private keys go to `.sim/demo-keys.json` (git-ignored). They are demo keys only; delete the folder with the demo company.
- The simulator picks guards whose shift (day 07–19, night 19–07, Freetown time) is on now; others wait and check every 5 minutes. About 5 % walk out of their site after 3 minutes (back after 15), about 2 % go silent after 4 minutes, and one presses SOS after 2 minutes. Options: `--api`, `--keys`, `--upload-every`, `--sample`, `--leave-share`, `--silent-share`, `--no-sos`, `--seed`.
- "Too many sign-ins" from the simulator means the API still has rate limits on.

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

### 2.5 Build a test APK on this PC (no EAS) — Phase 5

The Android tools are installed on this PC by `C:\Users\USER\Tools\install-android.ps1` (it downloads slowly and resumes; progress in `C:\Users\USER\Tools\android-install.log`, last line `DONE`). It puts Java 17 in `C:\Users\USER\Tools\jdk-17` and the Android SDK in `C:\Users\USER\AppData\Local\Android\Sdk` (platform 37, build-tools 37.0.0, NDK 27.1.12297006, CMake 3.22.1), and sets `JAVA_HOME` / `ANDROID_HOME` for your user. Open a **new** terminal afterwards so the settings apply.

1. In `apps/guard`: `npx expo prebuild --platform android --clean` (makes the `android/` folder; it is not committed).
2. `cd android` then `./gradlew assembleDebug -Dorg.gradle.jvmargs=-Xmx3g` (the first build downloads Gradle and libraries — slow on a slow line; later builds are quick).
3. The APK is `apps/guard/android/app/build/outputs/apk/debug/app-debug.apk`. Copy it to the phone (USB, or send it to yourself) and install. A debug APK loads its JavaScript from your PC (`pnpm --filter @guardops/guard dev`, same Wi-Fi).
4. For a stand-alone test copy use `./gradlew assembleRelease` (signed with the debug key — fine for testing, not for the Play Store). EAS (§2.2) stays the normal way to make pilot builds.
5. A stand-alone copy has its server address built in. Set it before step 1, e.g. `EXPO_PUBLIC_API_URL=http://<PC Wi-Fi address>:4000` (`ipconfig` → Wi-Fi → IPv4). Only an `http://` address lets the app use plain http (`app.config.ts`, `PLAIN_HTTP_TEST_SERVER`); pilot and store builds use `https://` and stay https-only. If prebuild says the `android` folder is busy, run `./gradlew --stop` in it first (and end any leftover `GradleDaemon` java process).

## 3. Production

- **Start:** one VPS running Docker Compose, with nightly `pg_dump` backups to object storage.
- **Scale path:**
  - Managed Postgres with TimescaleDB.
  - N stateless api/worker replicas behind a load balancer.
  - Managed Redis.
- The production set-up, backups and the restore drill are in §4 (Phase 10).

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
- An SOS raises an emergency alert at once (Phase 7 ladders: the site's supervisors and ops managers by default, repeated every 5 minutes until someone presses "I'm on it") and shows a red card on the admin Home for 24 hours.
- Server checks: see "Clock-in checks (Phase 4)" below (DECISIONS D-040–D-047).

### Clock-in checks (Phase 4)

- Refused outright: wrong signature, phone not linked / unlinked, fake-GPS app, phone failed Google's safety check. Everything else unclear is accepted for now and goes to **Needs checking** (menu, with a count). About 5% of good clock-ins also go there at random (Settings → Clock-ins).
- Supervisors check their own sites. Only owners, admins and ops managers can **Fix times** (guard profile → Clock-ins). Every refusal and fix needs a reason and is in the activity log.
- Registered face photos: approved in Needs checking or on the guard's profile. The nightly purge (02:45 UTC) deletes them 30 days after a guard leaves.
- Printed post QR codes: Sites → a post → checkpoints → print. A leaked code can be reused, so reprint (new code) if one is photographed and shared. At **Maximum** strictness guards must scan one.

### Phone safety check — Google Play Integrity (Phase 4, STUB until set up)

Until this is done, `INTEGRITY_PROVIDER=none`: nothing is enforced and every phone shows "not checked". To turn it on (about 20 minutes, free):

1. **Google Cloud:** at console.cloud.google.com create a project (e.g. "guardops-prod"). Note the **project number** (Dashboard → Project info).
2. **Enable the API:** APIs & Services → Library → "Google Play Integrity API" → Enable.
3. **Service account:** IAM & Admin → Service accounts → Create (name "integrity-decoder"). No roles are needed. Open it → Keys → Add key → JSON. Keep the file safe (it is a secret; never commit it).
4. **Link the app:** in Google Play Console (once the app exists there) → App integrity → link the Cloud project. Without Play Console, the app passes the project number itself (step 6) — this works for pilot APKs.
5. **Server settings** (API only, never the admin or app):
   - `INTEGRITY_PROVIDER=google`
   - `GOOGLE_SERVICE_ACCOUNT_JSON_B64=` the JSON key, base64-encoded. PowerShell: `[Convert]::ToBase64String([IO.File]::ReadAllBytes("key.json"))`
   - `GUARD_APP_PACKAGE=app.guardops.guard` (default)
   - Optional, stronger: `GUARD_APP_CERT_SHA256=` the SHA-256 of the app signing certificate (run `eas credentials` → Android → the keystore's SHA-256, without colons, lowercase). Then a re-signed copy of the app fails.
6. **App build:** set `EXPO_PUBLIC_GOOGLE_CLOUD_PROJECT_NUMBER` to the project number in the `pilot` and `production` profiles of `apps/guard/eas.json`, then rebuild (it is read at build time).
7. **Check:** restart the API, open the guard app on a real phone (or set it up again). In the database `devices.attestation_status` turns `passed`. A rooted phone or emulator turns `failed`, and its clock-ins are refused.

If Google is down or the key is wrong, nothing breaks: phones are recorded as "could not check" and keep working (the API logs a warning). iPhones are not checked yet (STUB).

### Patrols (Phase 5)

- **Settings → Patrols:** how often, early / grace minutes, tick or checkpoint (QR tags), alert after N missed in a row, note rule, "hardly moved" check, photo and voice notes (off by default). A change applies from the next clock-in; running shifts keep their settings. Sites and posts can override.
- **Missed patrols** are found by the worker every minute from a Redis sorted set (`guardops:patrol:due`). If Redis is wiped, restart the worker: it rebuilds the set from the database. One alert per missed streak shows on the **Alerts** page (and the Patrols → Alerts tab) and follows the "Missed patrols" ladder (Phase 7).
- **Patrol ticks** (`patrol_logs`) are kept 12 months (Timescale retention job) and are not compressed (D-056). Photos and voice notes are deleted after 90 days (worker, 03:15 UTC).
- **Checkpoint mode:** print the post's tags (Sites → a site → posts → checkpoints → Print QR posters) and stick them along the route. Guards must scan every tag of the post each round, in any order. NFC is not built (Phase 9).
- **Simulator:** `pnpm --filter @guardops/simulator start patrols --guards 1000` prints a planned shift; `apps/api/test/phase5-simulator.int.test.ts` plays it into the real engine.

### Live tracking (Phase 6)

- **Settings → Shift rules → Tracking:** on/off, upload interval (60–300 s, default 120), "tracking lost" after (5–60 min, default 10), warn the guard on the phone, random presence checks (off by default). "Left site" uses the existing grace time under Shift rules.
- **Path of a location point:** phone → `POST /v1/me/pings` → Redis Stream `guardops:pings` → worker (consumer group `ingest`) → `location_pings` + `shift_presence` → Redis hash `guardops:live:{company}` + Socket.IO pushes → Live Map. The worker must be running for the map to move.
- **Stuck points:** entries a worker took but never finished are retried after 60 s; after 5 failed tries they move to `guardops:pings:dead`. Check with `redis-cli XLEN guardops:pings` (should stay near 0) and `XLEN guardops:pings:dead` (should be 0; if not, read the worker log, fix, then `XRANGE` the entries). The worker logs a stats line every minute.
- **Left site / tracking lost** are found by a sweep every 30 s from `guardops:presence:due` (rebuilt from the database when the worker starts). Alerts show on the Live Map and the Alerts page, and are sent by the alert ladders (Phase 7, see "Alerts and messages").
- **Retention:** location points 90 days (Timescale retention job on `location_pings`), not compressed (D-063).
- **Live Map connection:** the browser connects to the API with its sign-in cookie; the page's origin must be in `CORS_ORIGINS`. Behind a proxy, allow WebSocket upgrades on the API host.
- **Guards whose pins stop ("tracking lost") often:** usually the phone maker's battery saver. Ask the guard to follow the app's battery guide (Help → "Stop the phone from closing the app").
- **`RATE_LIMITS=off`** is for the simulator on a dev PC only; the API refuses to start with it in production.

### Alerts and messages (Phase 7)

**How it flows.** Something goes wrong (late, absent, SOS, left site…) → one row in `alerts` → every 60 s the worker's alert tick (one worker at a time: Redis lock `guardops:alerts:tick-lock`) takes the next ladder step and writes the messages to `notifications_log` → after the commit the worker sends them (BullMQ queue `notify`). An SOS skips the wait and is sent at once. Settings → Alerts decides who is told and when; each person's **My alerts** page decides how (WhatsApp → SMS → email, plus free browser alerts). The worker must be running for any message to leave.

**Checking.** In development every channel is `console`: the message is printed in the worker log (`[console whatsapp] …`). The alert's **Details** on the Alerts page lists every message with its state (Waiting / Sent / Delivered / Read / Failed / Not sent) and the reason when it failed. Rows still "Waiting" after 2 minutes are resent by the next tick.

**Guard phone push (Expo → Firebase, free).**

1. Do RUNBOOK §2.1 first (the EAS project id must be in `app.config.ts`). Without it the app logs `STUB: push not registered` and guards get no pushes (everything else works).
2. Firebase: in the Firebase console make a project, add an Android app with package `app.guardops.guard`, download `google-services.json` to `apps/guard/` (git-ignored) and set `GOOGLE_SERVICES_JSON=./google-services.json` for the build (for EAS cloud builds: expo.dev → project → Environment variables → a **file** variable named `GOOGLE_SERVICES_JSON`); then in expo.dev → project → Credentials → Android → upload the **FCM V1 service account key** (Firebase → Project settings → Service accounts → Generate new private key). Never commit these files.
3. Make a new build (the push permission and channels come with it).
4. API and worker: `PUSH_PROVIDER=expo`. Optional `EXPO_ACCESS_TOKEN` if "enhanced push security" is on in expo.dev.
5. Test: sign in on the phone, open Home once (that sends the push token), then add the guard to a shift → the phone gets "You have a new shift".

**WhatsApp (Meta WhatsApp Cloud API).**

1. developers.facebook.com → create an app (type Business) → add **WhatsApp**. Add and verify the company's phone number (it must not already be used in the WhatsApp app).
2. Business settings → System users → make one (Admin) → generate a **permanent token** with `whatsapp_business_messaging` → `WHATSAPP_TOKEN` (SECRET). The phone number id from the WhatsApp → API setup page → `WHATSAPP_PHONE_NUMBER_ID`.
3. WhatsApp Manager → Message templates → create **`guardops_alert`**, category Utility, languages **English** and **French**, body with exactly two variables, e.g. `{{1}}: {{2}}`. Wait for approval (minutes to a day).
4. Webhook: App → WhatsApp → Configuration → Callback URL `https://<your API>/v1/webhooks/whatsapp`, verify token = any long random string → put the same string in `WHATSAPP_VERIFY_TOKEN`. Subscribe to the **messages** field. App settings → Basic → **App secret** → `WHATSAPP_APP_SECRET` (SECRET; the API refuses to start with `WHATSAPP_PROVIDER=cloud` without it).
5. API and worker: `WHATSAPP_PROVIDER=cloud`. Restart both.
6. Test: on **My alerts** type your phone, tick "Yes, send me alerts on WhatsApp", Save, press **Send me a test**.
7. Delivery reports that fail send the message again on the person's next channel. Reports are refused unless Meta's signature matches.

**SMS (D-120).** Two companies are built in; pick one (founder to-do, D-079) and fill only its lines in `.env`, then `$C up -d worker api`:

- **Africa's Talking** (`SMS_PROVIDER=africastalking`): `AT_USERNAME`, `AT_API_KEY` (SECRET), optional `AT_SENDER_ID` (an approved sender name, max 11 letters; empty = their shared number). Try it first with the sandbox: `AT_USERNAME=sandbox`, `AT_BASE_URL=https://api.sandbox.africastalking.com` and the simulator on their website.
- **Twilio** (`SMS_PROVIDER=twilio`): `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` (SECRET), `TWILIO_FROM` (a Twilio number `+1…`, an approved sender name, or a Messaging Service id `MG…`).

The worker refuses to start if the chosen company's lines are missing. Test: Settings → Alerts → **Send a test**, with your own number on My alerts and SMS ticked. A wrong number fails at once and goes to the next channel; "no credit" or the company being down is retried. `SMS_PROVIDER=console` (default) means SMS is skipped in production and the next channel (email) is used. Each SMS counts against the company's message allowance.

**Email.** Uses the same `MAIL_PROVIDER` / `SMTP_*` settings as invitations, read by the worker as well.

**Free browser alerts (Web Push).**

1. Once: `npx web-push generate-vapid-keys`. Put the public key in `VAPID_PUBLIC_KEY` (API **and** worker) and the private key in `VAPID_PRIVATE_KEY` (worker only, SECRET). `VAPID_SUBJECT` = a `mailto:` address of the company running GuardOps.
2. Restart. On **My alerts** press "Turn on for this browser" and allow notifications. The site must be served over https (localhost is fine for testing).
3. Changing the keys later switches everyone's browser alerts off; they must turn them on again.

**Message allowance.** WhatsApp + SMS per company per month, default 1,000 (owners are emailed at 80 % and 100 %; SOS always sends). Change it in the platform console → Companies → the number in "Messages / month" (a reason is required and it is audited).

**Proof that ladders fire exactly once.** `pnpm simulate ladders` (needs the demo seed and `pnpm dev`): four simulated guards — late, absent, missed patrols, SOS — over a fast-forwarded 2 hours, including a worker crash and restart; it prints any problem and exits non-zero. It adds rows to the demo company; re-seed afterwards for a clean demo. The same run is `apps/api/test/simulator-ladders.int.test.ts`.

### Pay, payslips and the client portal (Phase 8)

**How pay flows.** Anything that changes pay (a shift result, leave, a holiday, a salary, an advance, a waiver, the pay rules) marks that guard's month in `pay_dirty` (database triggers). The worker's pay tick (every 15 s, BullMQ queue `pay`, job `tick`) works the months out again into `pay_running_totals`, which the Pay page shows. A change to a **closed** month becomes a "Correction" line in the next open month (DECISIONS D-090). The Pay page shows "Updating N people…" while the worker catches up. **The worker must be running** or the Pay page goes stale.

**Closing a month.** Pay → Close month (from the payday set in Settings → Pay rules). The preview compares a full recompute with the running totals; any difference is shown and the recompute wins. Tick "I have checked the totals" → payslips are made and the month is locked (cannot be undone — fixes go into next month). Then the downloads appear: payroll and payout sheet, CSV or Excel. If the close fails half-way nothing is saved (one transaction) — just try again.

**Checks if numbers look wrong.**

- Pay page says "Needs a salary": the guard has no salary in their profile (Staff → guard → Pay tab).
- "Not final yet" / Estimate: some shifts have no result yet (the guard has not clocked in and the shift is not marked absent, or it has not ended). Shifts still without a result when the month is closed are left out and counted in the preview.
- A guard's numbers line by line: Pay → click the guard → "How it was worked out" and the calendar.
- Running totals stuck: `SELECT count(*) FROM pay_dirty;` should go down every 15 s. If not, check the worker log for `pay tick` errors.

**Payout sheet.** Settings → Client portal → Payout sheet: pick the columns, their order and the amount style. **STUB:** the exact bulk-upload format for a bank, Orange Money or Afrimoney is not built yet — send a sample file and it will be added.

**Payslip PDFs.** Made on demand by the API (pdfkit, built-in Helvetica font, English). Nothing to install.

**Client contacts and the portal.**

1. Settings → Users & roles → Invite person → role **Client viewer** → pick the client → Send. They sign in at the normal login page and land on `/portal` (only that client's sites).
2. Settings → Client portal: show guard names / clock-in photos (both on by default), the morning report on/off and its hour.
3. Clock-in photos show only for guards who agreed to the new photo text (the guard app asks on Home). A guard who never opens the app again will simply have no photo in the portal.

**Daily client report email.** The worker's `reports` job runs every 15 minutes and, from the chosen hour (default 07:00 company time), emails each client contact with an email address a PDF of yesterday — once per day per contact (`notifications_log`, template `daily_report`). It uses the same `MAIL_PROVIDER` / `SMTP_*` settings as invitations; without them it only prints to the worker log. To stop it for a company: Settings → Client portal → untick the report.

**Demo data.** `pnpm db:seed` now also closes **last month** (payslips for every guard, an advance spread over two months and a bonus), gives guards mobile-money payout details, and adds a client contact (`client@demo.guardops.test`, same password as the demo owner; change with `--client-email`). Use `--no-close-month` to leave last month open.

### Plans, invoices and payments (Phase 9)

**Before the first invoice.** Console → **Settings**: who invoices (name, address / tax number), **how to pay** (bank account, Orange Money / Afrimoney number — printed on every invoice and shown in each company's Settings → Plan & billing). Console → **Plans**: check the prices per active guard per month for **every currency** your companies use (the starting prices are placeholders: Standard SLE 50.00, Premium SLE 80.00). A company whose currency has no price gets a draft marked "no price" that cannot be sent.

**Each month.**

1. From the 1st (by the 3rd at the latest) the worker drafts last month's invoice for every company with billable days. Console → **Invoices → Draft**.
2. Open each draft: check the average guards and the total; add discounts or set-up fees as extra lines; **Send invoice**. It gets its number, a due date (the company's days to pay, default 14) and the owners get the PDF by email.
3. When money arrives (bank / mobile money), open the invoice → **Record payment** with the reference. Paid in full → the company is active again at once, even if it was paused.

**Late payment (automatic, hourly).** After the due date → "Payment late" banner and an email to the owners with the pause date. After the company's extra days (default 7) → **paused for non-payment**: the office can only look; **guards keep working**. Paying ends it immediately. To give a company more time: Console → company → **Payment terms** (reason required). A pause you make by hand (Companies → Pause) blocks guards too and is never lifted automatically.

**Trials.** New companies start on the Trial plan (50 guards) for the trial days you choose. Owners are reminded 7 days and 1 day before the end. To convert: company → **Move to plan** → Standard or Premium. A trial that ends without a move behaves like a late payment.

**Exceptions for one company.** Company → **Exceptions**: a bigger guard limit, more messages, a feature on or off — with a reason; written to both activity logs.

**Support view.** Company → **View as company** → give a reason → a new tab opens the company's office read-only for 30 minutes. The company sees a banner and can end it; the owners get an email. Every page you open is recorded.

**Health.** Console → **Health**: requests and server errors per minute, location points, the location queue (waiting / stuck), background jobs and message spend. Red error rate or stuck points → check the API and worker logs.

**Worker jobs** (queue `billing`): `usage` hourly at :05, `drafts` daily 02:30 UTC, `dunning` hourly at :20. Billing emails use the same `MAIL_PROVIDER` / `SMTP_*` settings; without them they only appear in the worker log. **STUB:** online payment (card / mobile-money checkout) — today payments are recorded by hand.

**Checks if billing looks wrong.**

- Usage missing for a day: `SELECT date, active_guards FROM usage_daily WHERE tenant_id = '…' ORDER BY date DESC LIMIT 10;` — the meter fills up to 7 missed days on its next hourly run; is the worker running?
- A draft didn't appear: the company had no billable days (trial plan all month) or the month's last day isn't measured yet (wait until the 3rd). You can make one by hand: company → **Make draft invoice**.
- Demo data: `pnpm db:seed` puts the demo company on Premium and adds two months of usage, a paid invoice and one waiting for payment (`--no-billing` to skip).

## 4. Production server (Phase 10)

One Linux server runs everything with Docker Compose (DECISIONS D-112). Files (photos, logos, PDFs) live in an S3-compatible bucket from a storage company, not on the server. Files: `infra/docker/docker-compose.prod.yml`, `infra/docker/Dockerfile`, `infra/docker/Caddyfile`, `.env.production.example`, `infra/backup/`.

**What runs**

| Service    | What it is                                                        | Reachable from the internet |
| ---------- | ----------------------------------------------------------------- | --------------------------- |
| `caddy`    | HTTPS for both addresses; gets and renews certificates by itself  | yes, ports 80 and 443       |
| `admin`    | the office website (Next.js)                                      | only through Caddy          |
| `api`      | the API and the live map socket                                   | only through Caddy          |
| `worker`   | background jobs (alerts, pay, billing, seals, photo stamps)       | no                          |
| `migrate`  | runs once at each start: applies new database changes, then stops | no                          |
| `postgres` | the database (PostGIS + Timescale)                                | no                          |
| `redis`    | queues, live positions, rate limits (password protected)          | no                          |

**Server size for the pilot.** 4 CPU cores, 8 GB memory, 80 GB SSD (Ubuntu 24.04 LTS). That carries the load-test company (5,000 guards) with room to spare (docs/LOAD_TEST.md). Set `PG_SHARED_BUFFERS` to about a quarter of the memory (2GB for 8 GB).

### 4.1 First set-up (about an hour)

1. **Server:** create it, install Docker (`curl -fsSL https://get.docker.com | sh`), open ports 22, 80 and 443 only (`ufw allow 22,80,443/tcp && ufw enable`).
2. **Addresses (DNS):** two A records pointing to the server, e.g. `app.yourcompany.com` (office website) and `api.yourcompany.com` (API). Both must share a parent (`.yourcompany.com`).
3. **Storage bucket:** create a **private** bucket (Cloudflare R2, Backblaze B2 or AWS S3) and an access key for it only. Turn on versioning if the provider has it.
4. **Email:** an SMTP account at an email company (see the go-live list); verify your domain there (SPF/DKIM records) so emails don't land in spam.
5. **Code and settings:**
   ```bash
   git clone https://github.com/mingis16/Security-MD.git /srv/guardops && cd /srv/guardops
   cp .env.production.example .env.production && chmod 600 .env.production
   nano .env.production        # every SECRET (random, all different) and every CHANGE line
   ```
   Make each secret with `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"` or `openssl rand -base64 32`. Keep a copy of `.env.production` in a password manager: **losing `AUTH_DATA_KEY` locks everyone's authenticator out.**
6. **Start:**
   ```bash
   docker compose -f infra/docker/docker-compose.prod.yml --env-file .env.production build
   docker compose -f infra/docker/docker-compose.prod.yml --env-file .env.production up -d
   docker compose -f infra/docker/docker-compose.prod.yml --env-file .env.production ps
   ```
   `migrate` shows "exited (0)"; the rest "running (healthy)". Open `https://app.yourcompany.com/login`.
7. **First platform admin:** `docker compose -f infra/docker/docker-compose.prod.yml --env-file .env.production exec api node dist/platform-bootstrap.js --email you@… --name "…"`. It prints a one-time password once. Then console → Settings (who invoices, how to pay) and Plans (real prices).
8. **Backups:** set up §4.3 the same day.

Short form used below: `C="docker compose -f infra/docker/docker-compose.prod.yml --env-file .env.production"`.

### 4.2 Updates

```bash
cd /srv/guardops && git pull
$C build && $C up -d        # migrate runs first; api and worker restart after it
$C logs --tail 50 api worker
```

The API and worker stop gracefully (finish requests and jobs). For a database change that takes long, do it at night. To go back: `git checkout <previous tag> && $C build && $C up -d` — database changes are not undone automatically, so take a backup (`infra/backup/backup.sh`) before every update.

### 4.3 Backups (D-111)

- **Database:** `infra/backup/backup.sh` makes a compressed `pg_dump` in `backups/`, writes its SHA-256, copies both off the server when `BACKUP_REMOTE` is set, and deletes local copies older than `BACKUP_KEEP_DAYS` (14).
- **Off the server (required):** install rclone (`apt install rclone`), `rclone config` → add your bucket provider (e.g. a second R2 bucket named `guardops-backups`), then `BACKUP_REMOTE=r2:guardops-backups` in `.env.production`. Set the remote bucket to delete files after 35 days.
- **Every night at 02:00:** `crontab -e` →
  `0 2 * * * cd /srv/guardops && infra/backup/backup.sh >> backups/backup.log 2>&1`
- **Files** (photos, PDFs) are in the storage bucket: turn on the provider's versioning (or replication) so a deleted file can be brought back for 30 days.
- **Check weekly:** `tail backups/backup.log` shows "done" every night, and the newest file is in the remote bucket.

### 4.4 Restore drill (do it monthly, and once before going live)

The drill restores into a **separate** database, so live data is never touched.

```bash
ls -lt backups/ | head -3                                   # newest backup
infra/backup/restore.sh backups/guardops-YYYYMMDDTHHMMSSZ.dump  # → database guardops_restore
```

It checks the SHA-256, restores with Timescale's restore steps and prints row counts (companies, people, attendance events, patrol logs, payslips, invoices). Compare them with the live database (`$C exec postgres psql -U postgres -d guardops -c "SELECT count(*) FROM users"`). Then `$C exec postgres psql -U postgres -c "DROP DATABASE guardops_restore"`. Write the date and result in the table below.

The automated version of this drill runs in CI: `packages/db/test/backup-restore.int.test.ts` dumps a database with real data, restores it into a fresh one and checks every table's rows, RLS and the integrity seals.

**Real disaster (server lost).** New server → §4.1 steps 1, 5 (same `.env.production` from your password manager) → `$C up -d postgres` → copy the newest dump from the remote into `backups/` (`rclone copy r2:guardops-backups/<file> backups/`) → `infra/backup/restore.sh backups/<file> guardops` (type REPLACE) → `$C up -d`. Point DNS at the new server. Data since the last nightly backup is lost (at most a day); guard phones keep their unsent events and send them again.

| Date       | Backup file | Rows match | Who | Notes                       |
| ---------- | ----------- | ---------- | --- | --------------------------- |
| 2026-12-08 | (CI drill)  | ✅         | CI  | automated drill, fresh data |

### 4.5 Watching the system

- **Console → Health** (Phase 9): requests and errors per minute, location queue, job queues, message spend.
- **Logs:** `$C logs -f --tail 100 api worker` (JSON, one line per request with `request_id` and `tenant_id`). Docker keeps them; set log rotation in `/etc/docker/daemon.json`: `{"log-driver":"json-file","log-opts":{"max-size":"50m","max-file":"5"}}`.
- **Uptime check (recommended):** a free monitor (UptimeRobot, Better Stack) calling `https://api.yourcompany.com/ready` every minute, alerting you by email / SMS.
- **Error tracking (D-109):** make a free Sentry project (platform "Node.js"; or a GlitchTip one), copy its **DSN** (Settings → Client Keys) into `SENTRY_DSN`, then `$C up -d api worker`. Every error the API or worker logs then also appears in Sentry with its request and company id (no names, no request bodies), at most 30 a minute per service. Turn on Sentry's email alerts for new issues. Test: `$C exec api node -e "import('@guardops/shared').then(async m=>{const r=m.createErrorReporter({dsn:process.env.SENTRY_DSN,service:'api',environment:'test'});console.log(r.capture(new Error('GuardOps test error')));await r.flush()})"` — an event id is printed and the error shows in Sentry within a minute. Empty `SENTRY_DSN` = errors only in the logs. Traces (OpenTelemetry) are not built.
- **Disk:** `df -h` monthly. Location points are kept 90 days (about 1 M points a day per 1,000 guards).

### 4.6 Integrity seals (D-116)

Every night at 01:30 UTC the worker seals yesterday's attendance events and activity logs for every company (a digest chained to the day before). To check a company has not been changed straight in the database:

```bash
$C exec api node -e "import('@guardops/db').then(async m=>{const {db,pool}=m.createDb({connectionString:process.env.DATABASE_PLATFORM_URL});console.log(JSON.stringify(await m.verifySeals(db,'<company id>'),null,1));await pool.end()})"
```

`problems: []` = nothing sealed has changed. A `changed` day means a row of that day was edited or removed outside the app; `chain_broken` means a seal itself was replaced. Restore that day from a backup to compare, and treat it as a security incident.

### 4.7 Load tests (Phase 10)

How to repeat the load test: docs/LOAD_TEST.md. Never run it against the live server with real companies; use a copy.
