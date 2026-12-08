# Progress — hand-off note

**Where the code lives:** `C:\Users\USER\Projects\Security-MD` (moved 2026-12-02 after Windows wiped the old folder under `INetCache` — see DECISIONS D-020). GitHub: `mingis16/Security-MD`.

**Current phase:** 10 · Hardening, usability & scale proof — **built on branch `phase-10` (from `phase-9`), awaiting founder review.** Phase 10 is the last phase in SPEC §18. On 2026-12-08 the founder asked to "finish writing the codes for everything (engineering aspect)" and pay for the outside services afterwards, so the remaining engineering gaps that need no payment were also built (SMS companies, error tracking, allowances, the client report email switch).
**Next:** no new phase. Going live needs the founder to pay for and set up the outside services (the go-live list in the Phase 10 hand-off), run the usability round (docs/UX_TEST.md) and repeat the load test on the real server (docs/LOAD_TEST.md).

**Branches:** `phase-1` is merged into `main`. `phase-2` … `phase-8` wait for review; `phase-9` builds on them.

**Founder to-do:** (1) Phase 0 UI-kit approval and the ⚠️ items D-012 … D-016 are still outstanding. (2) Phase 2 checklist further down. (3) **Phase 3:** make the free Expo account, do the first EAS build (RUNBOOK §2), run the 5-guard session (docs/UX_TEST.md), and get a Krio speaker to review `apps/guard/messages/kri.json` (now also with the SOS and "Are you safe?" words). (4) **Phase 4:** the checklist below; when ready, set up Google Play Integrity (RUNBOOK "Phone safety check", ~20 minutes, free). (5) **Phases 5 and 6:** the checklists below; measure the battery on a real 12-hour shift. (6) **Phase 7:** the checklist below; **choose an SMS company** (D-079); when ready set up WhatsApp, Firebase push and browser-alert keys (RUNBOOK "Alerts and messages"). The app needs a **new build** for pushes. (7) **Phase 8:** the checklist below; **send a sample bulk-payment file** from your bank / Orange Money / Afrimoney so the payout sheet can match it exactly (D-092); the guard app needs a **new build** for My Pay and the photo consent card. (8) **Phase 9:** the checklist below; set your real **prices** (Console → Plans) and **how to pay** (Console → Settings) before the first invoice. NFC checkpoints stay postponed (your choice); ask for them when you want them. (9) **Phase 10:** the checklist below; pay for and set up the go-live services (server, domain, email, file bucket, SMS company, WhatsApp, Sentry, backups bucket); follow RUNBOOK §4 to put it on the server; run the **usability round** (docs/UX_TEST.md, 5 guards + 2 office people); repeat the **load test on the real server** before many companies (docs/LOAD_TEST.md); have a **lawyer** check docs/PRIVACY.md and the erase rules (D-119).

---

## Phase 10 — built

**"Done when" (SPEC §18):** "All §3 targets are met under load; the usability tests pass; and the security checklist is complete." Status:

- **Security checklist:** ✅ done (`docs/SECURITY.md`); the accepted gaps are listed there.
- **Usability tests:** prepared (`docs/UX_TEST.md`, D-118). They need real people, so the founder runs them.
- **§3 targets under load:** ⚠️ **not proven on this PC** (`docs/LOAD_TEST.md`). Nothing failed and no data was lost. But one 4-core PC running k6, the API, the worker, Postgres and Redis together cannot reach the target rates, and Docker Desktop froze at 25 % and at full rate. The office pages for a 5,000-guard company load in under 1 s, except the once-a-month pay preview (about 1.4 s). The real test needs a production-size server (founder: part of the go-live list).

**What was built**

- **Production set-up (D-112):** Docker images for API, worker and admin website; `docker-compose.prod.yml` with Caddy (automatic HTTPS), a one-shot migration step, Postgres + Redis kept off the internet; RUNBOOK §4 step by step. CI builds the images and starts the whole stack on every push. `COOKIE_DOMAIN` is required (D-114).
- **Backups (D-111):** nightly `pg_dump` + checksum + copy to an outside bucket; restore into a separate database; the restore drill runs in CI on every build.
- **Security review (D-110, D-114):** trusted-proxy hops for client addresses, API reference pages off in production, admin security headers, patched spreadsheet sub-packages, SMTP sign-in.
- **Integrity seals (D-116):** a nightly digest of each day's attendance events and activity logs, chained day to day; a command checks them.
- **Personal data (D-119):** Guard → **Personal data** → _Download data_ (one file) and _Erase data_ (only after the guard is switched off and their pay is closed). `docs/PRIVACY.md` is complete.
- **Load tests (D-113, D-115, D-117):** `infra/k6/guards.js` (phones: sign-in, clock-in, location points, patrol ticks, live map lag) and `infra/k6/admin.js` (office pages). Fixes found by them: long id lists as one array parameter (pay for 5,000 guards failed before); a faster leave lookup in pay. The pay query's small sort-to-disk was measured and left alone (a bigger `work_mem` made it slower).
- **SMS (D-120):** Africa's Talking and Twilio both built; pick one with `SMS_PROVIDER` and its keys.
- **Error tracking (D-109):** every error the API or worker logs goes to Sentry or GlitchTip once `SENTRY_DSN` is set. No SDK; never sends names or request bodies.
- **Allowances:** Guard → Pay → the salary form now has **Allowances (every month)** (transport, food, risk, other). Payroll already counted them; the office couldn't enter them before.
- **Morning report email switch (D-121):** a client contact turns the email off or on in the client portal (**Emails**); the office can do it on Settings → Users. Both are in the activity log.

**Database:** `0011_privacy.sql` (erased guards), `0012_daily_report_off.sql` (client contact email switch).

### Phase 10 manual checklist

_On the dev PC: `pnpm dev:services`, `pnpm db:migrate` (adds 0011 and 0012), then `pnpm dev`._

1. **Allowances:** open a guard → **Pay** → _Change salary_: type a salary, click **Add an allowance**, choose _Transport_, type 250, a reason, **Save salary**. The current salary shows "Plus allowances: Transport …". Open **Money → Pay** for this month → the guard's pay includes the allowance.
2. **Personal data:** a guard → _Personal data_ → **Download data** → a JSON file with their shifts, clock-ins and pay. Switch the guard off, close their months' pay, then **Erase data**: type a reason and the badge number → the guard disappears from Staff; their payslips stay under Money → Pay.
3. **Client email switch:** sign in as a client contact → the portal → **Emails** → untick _Morning report by email_. As the owner: Settings → Users → that contact shows the box unticked; tick it again. Settings → Activity log shows both changes.
4. **SMS (after choosing a company):** fill `SMS_PROVIDER` and its keys in `.env` (RUNBOOK "Alerts and messages"), restart the worker, tick SMS on _My alerts_, Settings → Alerts → **Send a test** → the SMS arrives.
5. **Error tracking (after making a Sentry project):** set `SENTRY_DSN`, restart, run the test command in RUNBOOK §4.5 → the test error shows in Sentry.
6. **Production (when the server is paid for):** follow RUNBOOK §4.1; then §4.4 restore drill once.
7. **Usability round:** docs/UX_TEST.md "Phase 10 final usability round".

## Phase 9 — built

**"Done when" (SPEC §18):** "I can create a tenant on a trial, convert it to paid, see its usage, invoice it, and suspend/reactivate it." ✅ `apps/api/test/phase9.int.test.ts` does exactly that on a real database: new company on **Trial** → moved to **Standard** (active) → the meter measures its days (console + company see them) → last month's draft (10 guards × SLE 50.00) gets a discount line and is **sent** (number, due in 14 days, PDF to the owner) → one day after the due date **Payment late** → 7 days later **paused for non-payment** (office read-only, guard still works) → payment recorded → **active at once**. Plus: guard limit and client portal switched off by the plan, a missing price blocks sending, a manual pause still stops guards, the support view (one-time link, read-only, every request recorded, owner told, ended by either side) and the health page.

**How it works (D-098 … D-107):** plans carry a price per active guard per month **per currency**, features and limits; one company can get exceptions. Every hour the worker measures each finished day (guards with a shift that day). After a month ends the worker drafts invoices; the platform checks, adjusts and sends them; payments are recorded by hand (online payment is a STUB). Late payment moves a company to "Payment late", then after its extra days to an **unpaid pause** where the office is read-only and guards keep working; paying ends it at once.

**Database** (`0009_billing.sql`): plans (Trial / Standard / Premium, placeholder prices), platform settings (who invoices, how to pay), daily usage, invoices (global number sequence), invoice payments, support-view sessions; company plan exceptions, payment terms and why a pause happened. RLS on every company table.

**Worker:** queue `billing` — usage hourly, drafts daily, late-payment steps hourly; owner emails sent after each change commits.

**API:** `GET /v1/billing` and invoice PDFs for the company; console `GET|POST /v1/platform/plans`, `/v1/platform/tenants/:id/billing | plan | plan-overrides | billing-terms | invoices | support-view`, `/v1/platform/invoices` (+ `/:id/lines | issue | payments | void | pdf`), `/v1/platform/settings/billing`, `/v1/platform/health`; `POST /v1/auth/support-view` (+ `/end`). Plan checks on adding guards (one by one, import, switching back on), client contacts and the portal, patrol photos / voice notes, photo keep time, WhatsApp / SMS. `GET /v1/auth/me` now carries the plan, what is owed and the support view.

**Admin**

- **Platform console** with a menu: **Companies** (plan, unpaid pause, active guards; click a company), a company's **billing page** (plan & status, move plan, payment terms, exceptions, usage by day, invoices, status history, support views, **View as company**), **Invoices** (filter, open one: lines, extra lines, send, record payment, cancel, PDF), **Plans** (prices per currency, limits, features, archive), **Health** (last hour minute by minute, queues, message spend) and **Settings** (who invoices, how to pay).
- **Settings → Plan & billing** for owners and admins: plan and what it includes, this month's average guards, invoices with PDFs, how to pay.
- **Banners** on every office page: payment late (with the pause date), paused (unpaid or by hand), trial ending, and the support view (who, why, until when, **End**). Settings pages are read-only during a support view.

### Phase 9 manual checklist

_On the dev PC: `pnpm dev:services`, `pnpm db:migrate` (adds 0009), a fresh `pnpm db:seed` (Premium plan, two months of usage, one paid and one waiting invoice), then `pnpm dev`._

1. Sign in to the **platform console** (`/platform/login`) → **Plans**: Trial, Standard, Premium. Edit Standard → add a price for another currency (e.g. NGN 1500.00) → Save.
2. **Settings**: type your company name and how to pay → Save.
3. **Companies** → **New company** (trial 14 days) → accept the owner invite in Mailpit / the API log. Open the company: status **Trial**, plan Trial.
4. As that owner: add 2 guards → fine. In the console set an **exception** guard limit 2 → as the owner try a third guard → "This is not included in your plan … up to 2 guards". Remove the exception.
5. Console → company → **Move to plan** → Standard (reason) → status **Active**; the owner's Settings → **Plan & billing** shows Standard and SLE 50.00 per guard.
6. Open the demo company → **Usage**: days with active guards. **Invoices**: last month's sent invoice; the one before is paid. Download the PDF.
7. On the demo company press **Make draft invoice** for an earlier month with usage (or wait for the worker on the 1st) → open the draft → add "Launch discount -100.00" → **Save lines** → **Send invoice** → the owner gets the PDF.
8. **Late payment:** company → Payment terms → days to pay 1, extra days 0 (reason) → send a draft dated in the past… or wait for the hourly step after the due date → the owner sees **"A payment is overdue…"**, then **"Your account is paused because a payment is overdue"**; office buttons refuse changes; a guard can still clock in.
9. **Record payment** (mobile money, a reference) → the owner's banner disappears straight away.
10. **Pause** a company by hand on the Companies page → the guard app cannot sign in ("account paused"). Reactivate.
11. **View as company** on a company (reason ≥ 10 letters) → a new tab opens its office with the blue support banner; try saving a setting → refused; **End** → back to sign-in. The owner got an email; Settings → Activity log shows it.
12. Console → **Health**: requests per minute move while you click around; background job queues are listed.

**"Done when" (SPEC §18):** "Table-driven payroll tests pass with exact totals; running totals match a full recompute for the seeded month; a guard can read and hear their pay." ✅

- **Payroll table** (`packages/shared/test/payroll.test.ts`): exact take-home to the minor unit for a table of cases (absences, penalties, lateness flat / per-minute / tiered, left early, missed patrols, extra shifts, public holidays, paid and unpaid leave, mid-month salary change and start/end dates, advances in instalments, bonuses, waivers, the deduction cap), plus lines, summary, flags and determinism. A test also fails the build if float maths appears in money or payroll code.
- **Seeded month** (`packages/db/test/seed-pay.int.test.ts`): the demo seed closes last month; for every guard **running totals = payslip = a fresh full recompute**, to the minor unit, and every payslip's lines add up to its take-home.
- **Guard reads and hears their pay** (`apps/guard/test/phase8.test.tsx`): My Pay shows the take-home in big numbers and the reasons; 🔊 says "So far in December 2026 you have SLE … Salary … Added … Taken off … Days worked …"; works offline from the last copy; "Ask about my pay" sends the question. API side (`apps/api/test/phase8.int.test.ts`): a guard sees and downloads only their own pay.

**How it works (D-086 … D-097):** every change that affects pay marks that guard's month; the worker works it out again within ~15 s, so the Pay page is always nearly up to date. On payday the office closes the month: a full recompute is compared with the running totals, then payslips are made and the month is locked. Later fixes to a closed month appear as a "Correction" line next month. Clients see their own sites only, with names and clock-in photos unless switched off — and only photos of guards who agreed to the new photo text.

**Database** (`0008_pay.sql`): leave, public holidays, adjustments (advances, loans, uniform, bonuses, corrections; instalments), waivers, pay periods, running totals, the `pay_dirty` outbox and its triggers, payslips (with rules snapshot) and append-only payroll lines, pay questions; payout details and `client_id` on users. All with RLS.

**Worker:** pay tick every 15 s (running totals, corrections for closed months); the daily client report email (checked every 15 min, sent from 07:00 company time).

**API:** `GET /v1/pay/periods/:period` (+ `/preview`, `POST /lock`, `/export?kind=payroll|payout&format=csv|xlsx`), `GET /v1/pay/guards/:id?period=`, leave / holidays / adjustments / waivers / payout details, payslip PDFs, pay questions + answers; `GET /v1/me/pay`, `GET /v1/me/payslips/:id/pdf`, `POST /v1/me/pay/questions`, `POST /v1/me/consents/photo`; `GET /v1/reports/attendance`; `GET /v1/portal/overview | history | issues | report.pdf`. Invitations take a `clientId` for client contacts.

**Admin**

- **Pay** page: month by month, totals, filters (lots taken off / problems / not final), search; **Close month** with the reconciliation and a confirm tick; downloads (payroll, payout sheet; CSV / Excel); guards' questions with an answer box.
- **A guard's pay:** take-home, salary / added / taken off, every line with **Waive** / Undo, a calendar of the month's shifts, advances / loans / bonuses (add, cancel with a reason), leave (mark, cancel), payout details, payslip PDF.
- **Reports:** attendance, lateness, patrol % and hours by site, client or guard for any dates; CSV / Excel.
- **Settings → Public holidays** (replaces the STUB card) and **Settings → Client portal** (names, photos, morning report, payout sheet columns).
- **Client portal** (`/portal`): who is on duty now with photo, today's numbers, issues, the last 14 days, yesterday's PDF. Client contacts who sign in go straight there. Pay and Reports are hidden from people who cannot use them. Inviting a client viewer asks which client.

**Guard app**

- **My Pay** tab (replaces the STUB): big take-home, salary / added / taken off, days, the reasons, past payslips, **Ask about my pay** and the office's answers; 🔊 reads it out; works offline.
- **Photo consent v2:** a Home card asks guards to read and agree that clients may see their clock-in photo; new guards agree at set-up. English, French and Krio (DRAFT).

### Phase 8 manual checklist

_On the dev PC: `pnpm dev:services`, `pnpm db:migrate` (adds 0008), a fresh `pnpm db:seed` (it now closes last month — note the client contact email it prints), then `pnpm dev`._

1. Sign in as the demo owner → **Pay**. Last month says **Closed** with totals; open a guard → the lines add up, the advance shows "part 1 of 2". Download **Payroll (Excel)** and **Payout sheet (CSV)** and open them in Excel.
2. Go to this month: "Estimate" chips. Open a guard → **Waive** a late or absent line with a reason → within ~15 s the Pay list shows the new take-home. **Undo** it.
3. On the same guard: **Mark leave** for two days next week (Sick) → their booked shifts on those days show "On leave" in Schedule. Cancel the leave → they come back.
4. Add a **Bonus** of 100 and a **Salary advance** of 300 over 3 months → this month changes; cancel the bonus with a reason.
5. **Settings → Public holidays:** add a date in this month that a guard works → their pay gets a "Public holiday" line.
6. **A change to a closed month:** in last month's calendar for a guard, waive an absent day (or change their salary from the 1st of last month) → this month gets a **Correction** line; last month's payslip does not change.
7. Download a **payslip PDF** and print it.
8. **Reports:** last 7 days by site, then by guard → Excel.
9. **Settings → Client portal:** untick "Show clock-in photos" → Save; tick it again. Change the payout columns and amount style → download the payout sheet again.
10. Sign out → sign in as the **client contact** → you land on **Your sites**: only that client's sites, who is on duty, issues, the last 14 days. Press **Yesterday's report (PDF)**. Try opening `/pay` → you are sent back to the portal.
11. As the owner: **Settings → Users & roles → Invite person → Client viewer** → it asks for the client.
12. Sign in as a **supervisor**: no Pay in the menu; Reports shows only their sites.
13. Worker log (or Mailpit with SMTP): after 07:00 company time each client contact gets "Daily report" once.
14. _On a real Android phone (new build):_ Home shows the **"We changed who can see your clock-in photo"** card → read and agree. Open **My Pay** → the big number, the reasons; press 🔊 (English, French, Krio). Tap last month under Past payslips. **Ask about my pay** → the question appears on the website's Pay page → answer it → it shows in the app. Turn on airplane mode → My Pay still shows the last copy.

---

## Phase 7 — built

**"Done when" (SPEC §18):** "Simulator triggers late/absent/missed-patrol/SOS; escalations fire exactly once per step." ✅

- **Ladders test** (`apps/api/test/simulator-ladders.int.test.ts`, also `pnpm simulate ladders`): on the demo company, four simulated guards — one late, one absent, one missing patrols, one pressing SOS — run through a fast-forwarded 2 hours with a supervisor and an ops manager. Each ladder step reaches each person exactly once; the SOS repeats every 5 minutes until "I'm on it", then stops; a worker crash and restart in the middle sends nothing twice and loses nothing; the late guard clocking in closes their alert.
- **DB tests** (`packages/db/test/phase7.int.test.ts`): ladder steps, digests, the allowance (80 % / 100 % emails; SOS ignores it), channel fallback, resend of stuck messages, safety checks.
- **API tests** (`apps/api/test/phase7.int.test.ts`): the Alerts page API (supervisors see only their sites), acknowledge / resolve / replace, My alerts, browser alerts, push token, "I'm safe", the signed WhatsApp webhook, Home set-up checklist, absent count, schedule patrol %.

**How it works (D-074 … D-085):** every problem becomes one alert with a ladder — who is told, and after how many minutes. Every minute the worker takes the next step and sends the messages after saving them, so nobody is told twice. "I'm on it" stops the ladder; "Resolve" closes it with a note; a guard who clocks in, comes back or says "I'm safe" closes their own alert. Each person picks how they are told (WhatsApp → SMS → email by default, plus free browser alerts); guards get phone pushes. WhatsApp and SMS count against the company's 1,000 a month; SOS and missed safety checks always send.

**Database** (`0007_alerts.sql`): alert status, ladder progress and the new kinds on `alerts`; `notifications_log` (one row per message, unique de-duplication key, delivery state); people's phone, WhatsApp "yes" and channel order; `web_push_subscriptions`; guards' push tokens; `tenants.message_quota_monthly`; safety-check time on `shift_presence`. All with RLS.

**Worker:** the alert tick (lock, late / absent / safety-check detection, ladder steps, digests, allowance), the `notify` queue, senders for Expo push, WhatsApp Cloud API, email (SMTP) and Web Push, plus console senders for development; SMS is console only (STUB, D-079).

**API:** `GET /v1/alerts` (+ `/counts`, `/usage`, `/:id`), `POST /v1/alerts/:id/acknowledge | resolve | replace`, `GET /v1/alerts/:id/replacements`; `GET/PUT /v1/me/notifications`, `POST /v1/me/notifications/test`, browser-alert subscribe / unsubscribe, `POST /v1/me/push-token`; `GET/POST /v1/webhooks/whatsapp` (signed); `GET /v1/company/setup`; platform `POST /v1/platform/tenants/:id/message-quota`. Pushes to guards (new / removed / moved shift, open shift, replacement, "help is coming") are real now (queued to the worker).

**Admin**

- **Alerts** page (menu badge): emergencies first and flashing; "I'm on it", details (timeline, every message and whether it arrived), resolve with a note, **Send a replacement** (nearest first, fewest hours; nobody who would break rest or hours rules). Live updates.
- **Settings → Alerts:** who is told and when for each kind (up to 5 steps, repeats for SOS), "Are you safe?" checks (off by default), small patrol problems on/off, this month's messages against the allowance.
- **My alerts** (Settings → Notifications): my phone, "yes" to WhatsApp, the order to try, a test message, browser alerts on this computer.
- **Home:** an **Absent** card and the real set-up checklist (hidden once everything is done). **Schedule** cells show patrol % so far and "Absent". Patrols keeps a patrol-only Alerts tab with a link to the Alerts page. **Platform** console shows and changes each company's message allowance.

**Guard app**

- Sends its push token (STUB log until the EAS project id is set); loud Android channels for SOS and safety checks; a push while the app is open refreshes Home.
- After an SOS, Home says **"Waiting for an answer…"**, then **"Help is coming — Aminata saw your SOS"**.
- With no signal, an SOS also offers **"Also send a text message"**: the messages app opens with the supervisor's and company's numbers, the words and a map link.
- **"Are you safe?"** (if the company turns it on): a loud alarm and a giant **I'M SAFE** button.
- New words in English, French and Krio (DRAFT).

### Phase 7 manual checklist

_On the dev PC (`pnpm dev:services`, then `pnpm db:migrate` — adds 0007 — and `pnpm dev`; all channels print in the worker log):_

1. Sign in as the demo owner. **Settings → My alerts:** type your phone, tick WhatsApp, press **Send me a test** → the worker log shows `[console whatsapp]` (and email). Change the order (email first) → Save → test again.
2. **Settings → Alerts:** see the default ladders and "0 of 1000" messages. Change "Late" step 2 to 15 minutes → Save.
3. In another terminal: `pnpm simulate ladders` → it ends with "no problems". Open **Alerts**: late, absent, missed patrols and SOS appear (SOS on top, red). Re-seed the demo company afterwards (`pnpm db:seed` into a fresh database) for a clean demo.
4. On an open "Late" alert: **Details** → the timeline and each message. **Send a replacement** → pick a guard → the alert closes as "Replacement sent" and the schedule shows the new guard.
5. Press **I'm on it** on an alert, then **Resolve** with a note. Try the Active / Resolved views and the kind and site filters. The menu badge follows.
6. **Home:** the Absent card and the set-up checklist (for a brand-new company it shows what is missing). **Schedule:** a cell with a patrol % and an "Absent" chip.
7. Sign in as a supervisor: Alerts shows only their sites; they can press "I'm on it" but not "Send a replacement" (D-084).
8. Browser alerts (needs VAPID keys, RUNBOOK): **My alerts → Turn on for this browser** → raise an alert → a pop-up appears even with the tab closed.
9. **Platform console → Companies:** click the "Messages / month" number → change it with a reason → Settings → Alerts shows the new allowance.
10. _On a real Android phone (after a new build with the EAS project id and Firebase file):_ open Home once (sends the push token). Press and hold SOS → "Waiting for an answer"; on the website press "I'm on it" → the phone gets a push and shows "Help is coming". In airplane mode press SOS → "Also send a text message" opens Messages with the numbers and a map link. Turn on "Are you safe?" checks (30 minutes) → after 30 minutes the phone rings → press I'M SAFE; ignore the next one → the supervisor gets an emergency alert.

---

## Phase 6 — built

**"Done when" (SPEC §18):** "1,000 simulated guards move smoothly on the map with under 5 s latency." ✅

- **1,000-guard test** (`apps/api/test/live-pipeline.int.test.ts`): 1,000 shifts send location batches in a burst (50× the real rate) through the real stream, worker code and live-map pushes. Every guard reaches the map; from upload to the browser **p95 ≈ 1.5 s** (limit 5 s). The 500 guards scripted to leave their site get exactly one "left site" alert each, and the map's snapshot shows 500 green / 500 red. (It writes the shifts and stream entries directly; the phone-to-API part is covered by the tests below.)
- **Simulator live mode** (`apps/api/test/simulator-live.int.test.ts`): the demo seed, then simulated phones over HTTP against the real API: PIN sign-in, signed clock-in, signed batches, a guard walking out of the site, a phone going silent, an SOS, and clock-out when stopped.

**How it works (D-061 … D-068):** after clock-in the phone shows a "Sharing your location" notice and takes a GPS fix about every 30 s. It keeps only useful points (moved ≥ 15 m, or every 2½ minutes, or crossing the site edge) and sends them, signed, every 2 minutes, or at once when the guard leaves or comes back. The API checks and queues them (Redis Stream); the worker stores them (kept 90 days) and updates each shift's picture. Outside the site longer than the grace time (default 5 min) → **left site** (red). No points for 10 min → **tracking lost** (amber, "phone may be off"). Recording stops at clock-out, or 1 hour after the shift's end at the latest.

**Database** (`0006_tracking.sql`): `location_pings` (Timescale hypertable, daily chunks, append-only, 90-day retention, no compression: D-063), `shift_presence` (one row per shift: zone, last point, counts), `presence_events` (left site / back / lost / resumed / check missed: D-064), `presence_checks`; consent columns on `users`. All with RLS.

**Shared:** batch and point schemas, `pingTime` (server dates every point), `keepPoint`, `classifyPoint`, the zone/tracking state machine, presence-check planning, live-map types and status colours.

**API**

- `POST /v1/me/pings` (signed batches; answers "stopped" when there is no open shift), `POST /v1/me/consents/tracking`.
- Today on the phone carries the tracking settings; random presence checks come back in the upload reply.
- Live map: `GET /v1/live/snapshot`, `GET /v1/live/route/:assignmentId`, a Socket.IO connection for pushes (cookie sign-in, Origin check, supervisors only their sites: D-067). `GET /v1/today` for the Today page; `GET /v1/live/summary` for Home.
- `RATE_LIMITS=off` (development only) so the simulator can sign in many phones (D-071).

**Worker:** reads the location stream (consumer group, retries, dead-letter stream), stores points, raises / closes alerts, pushes to the map (one update per guard per 5 s; status changes at once), and sweeps every 30 s for grace times ending, silence and missed presence checks. Pushes to supervisors' phones are a STUB log until Phase 7.

**Admin**

- **Live map** in the menu: guards as pins coloured by status (green on site, amber warning, red left site / SOS, grey not seen), each with its own symbol (✓ ! ✕ –), grouped into bubbles when zoomed out (a bubble takes its worst colour). Filters by site, status and name; a list beside the map; click a guard for their route today and a timeline (clock-in, left site, back, lost…). A red banner for urgent alerts. Updates arrive live; a chip shows "Live" or "Reconnecting".
- **Today** page: everyone booked today (or another day), with status, clock times, site and last seen; filters and paging; refreshes every 30 s.
- **Home** shows real numbers: on duty, of expected, left site, tracking lost, SOS.
- **Settings → Shift rules → Tracking:** on/off, upload interval, "tracking lost" after, warn the guard, presence checks (off by default).

**Guard app**

- Tracking starts after clock-in (with a one-time consent screen that says exactly what is shared and when), shows a chip on Home ("Location shared" / "Location not shared"), warns "You are outside your site" during the grace time, and answers presence checks with a selfie.
- **Battery guide** (Help → "Stop the phone from closing the app"): step-by-step for Tecno, Infinix, itel, Samsung, Xiaomi, Huawei, Oppo and others; shown again after tracking was lost.
- New words in English, French and Krio (DRAFT).

**Demo data:** `pnpm db:seed` makes a demo company (~1,000 guards, 150 sites around Freetown, a fortnight of rosters) and the simulator's phone keys (`.sim/`, never committed). `pnpm simulate live --guards 50` moves them on the Live Map.

### Phase 6 manual checklist

_On the dev PC (`cp .env.example .env`, `pnpm dev:services`):_

1. `pnpm db:migrate` (adds the Phase 6 tables), then `pnpm db:seed`. It prints the demo owner's sign-in and the guards' PIN.
2. Start the API with rate limits off for the simulator: in `.env` set `RATE_LIMITS=off`, then `pnpm dev`.
3. Sign in to http://localhost:3000 as the demo owner (set up the authenticator). Open **Live map**.
4. In another terminal: `pnpm simulate live --guards 200`. Within a minute pins appear around Freetown and move. Zoom out: bubbles with numbers; a bubble with a red guard is red.
5. After ~3 minutes about 10 guards walk out of their site: after the grace time (5 min) they turn red and a red banner appears. After 15 minutes away they come back and turn green.
6. After ~4 minutes a few phones go silent: after 10 minutes they turn amber ("tracking lost").
7. One phone presses SOS after ~2 minutes: the SOS card on Home and the banner on the Live map.
8. Click a guard: their route today and the timeline. Filter by site and by "Left site".
9. **Today** page: everyone booked today with status; try another day. **Home**: the numbers match.
10. **Settings → Shift rules → Tracking:** change the upload interval to 60 s → Save. Stop the simulator (Ctrl+C, or `--clock-out` to clock everyone out).
11. Sign in as a supervisor with one site: the Live map shows only that site's guards.
12. _On a real Android phone (after a new build):_ clock in → the consent screen → the "Sharing your location" notice. Walk 300 m away: the phone warns you and, after the grace time, the Live map shows you red. Walk back. Leave the phone in a pocket for an hour with the screen off: the pin keeps moving. Note the battery used over a full shift (target ≤ 15 %).

---

## Phase 5 — built

**"Done when" (SPEC §18):** "patrol simulation passes; missed patrols are detected on time." ✅

- **1,000-guard simulation** (`apps/api/test/phase5-simulator.int.test.ts`, seed 20261205). It runs 1,000 guards on a full shift through the real database, with seven kinds of behaviour: careful, often late, skips rounds, goes offline and sends everything at the end, taps twice, walks off site, and clocks in late. A missed-patrol check runs every 5 simulated minutes. For **every guard**, the patrols done, on time, late and missed, and the alert raised or not, match the simulator's own count exactly. Last run: 17,197 ticks, 103 checks, 349 alerts, slowest check 7.8 s for 1,000 shifts.
- Tests prove a patrol **can't** be ticked outside the site, twice for the same round, or outside a round's window. A missed round is marked within one check (every 60 s) of its window closing. The missed-patrol alert is raised once after the set number of misses in a row (default 2), and only then.

**How a shift's patrols work (D-052, D-053):** round _k_ is due at shift start + _k_ × the interval, until the shift ends. A guard can tick from a few minutes early ("Can tick this early") until the next round opens; up to "Still on time until" counts as **on time**, after that as **late**. A round with no tick when its window closes is **missed**. Only rounds while the guard was clocked in count: a guard who clocks in at 09:00 isn't charged for 07:00.

**Database** (`0005_patrols.sql`): `patrol_logs` (one row per tick, append-only, a Timescale hypertable, kept 12 months, no compression yet: D-056); `patrol_shifts` (each shift's counters and round bits, rebuilt from the logs if lost); `alerts`. All with RLS.

**Shared** (151 tests): the round timetable and windows (`slotDue`, `slotWindow`, `slotAt`, `countingRange`), the patrol verdict (`patrolVerdictFor`), missed counting (`newlyMissed`, `missedStreak`), and the new request/answer types.

**API**

- The guard's tick is a signed event like a clock-in (`type: PATROL`). It is checked for site boundary, phone, mock GPS and clock, plus the round window, double ticks and checkpoints. A double tick answers "already done" and is not stored.
- "Today" on the phone now carries each shift's patrol plan (interval, windows, rounds done).
- Photo and voice notes: photos use the clock-in photo upload (`POST /v1/me/selfies`); voice notes `POST /v1/me/voice-notes` (upload links, AAC audio). Files are deleted after **90 days** (D-055).
- Admin: `GET /v1/patrols/shifts`, `/shifts/:id`, `/summary` (by site, guard or day), `/issues` (problems reported), `/export.csv`, `GET /v1/alerts`, `POST /v1/alerts/:id/resolve`. Supervisors see only their sites (D-059).

**Worker:** keeps a list of upcoming deadlines in Redis and checks it every 60 s (parallel, 1,000 shifts in under 8 s). It marks missed rounds, raises alerts (push is a STUB log until Phase 7), shrinks patrol photos, and deletes 90-day-old photos and voice notes nightly at 03:15 UTC. On start it rebuilds the deadline list from the database.

**Admin** (44 tests, 5 new)

- **Patrols** in the menu, with four tabs:
  - **Shifts:** today's (or any day's) shifts as _done/expected · %_, green ≥ 90 %, amber 70–89 %, red below. Open one to see a dot for each round and every tick with time, problems, note, photo and voice note.
  - **Completion:** by site, guard or day, for up to 92 days.
  - **Problems reported:** a feed you can filter by type.
  - **Alerts:** "missed patrols" alerts, which people allowed to can mark **handled**.
- **Download spreadsheet** (CSV, safe against spreadsheet formulas).
- **Settings → Patrols:** "Flag patrols when the guard hardly moved" (+ metres), "Guards can add a photo after a patrol", "Guards can add a short voice note (up to 30 seconds)". Photo and voice are **off** by default.

**Guard app** (40 tests, 13 new)

- While clocked in, Home shows the **patrol card**: "Next patrol in 12 min" → **Patrol now** → "PATROL LATE — DO IT NOW", "Patrol 3 of 16", and "All patrols done" at the end.
- **Patrol round:** location → (scan every tag if the post uses checkpoints) → **How is everything?** (All clear, or tap problems + a short note) → optional photo / voice note (if the company turned them on) → **SEND PATROL**. Works offline like clock-ins; voice notes queue too.
- Phone reminders when each round opens (up to 12 ahead, cancelled at clock-out).
- New words in English, French and Krio (DRAFT).

### Phase 5 manual checklist

_In a browser (with `pnpm dev` running):_

1. `pnpm db:migrate` (adds the Phase 5 tables).
2. **Settings → Patrols:** turn on photo and voice notes → Save.
3. Patrols come from phones (steps 7–12), so do those first, or let the phone run through a shift. (`pnpm --filter @guardops/simulator start patrols` only prints a planned shift and its expected counts; for live demo data use `pnpm db:seed` + `pnpm simulate live`, Phase 6.) Open **Patrols**: rows show _done/expected · %_ in green, amber or red. Open one: the dots and ticks show.
4. **Completion** tab: switch between site, guard and day. **Problems reported**: filter by "Fire or smoke". **Download spreadsheet** opens in Excel with one row per tick.
5. **Alerts** tab: open a "Missed patrols" alert → **Mark as handled** → it leaves the list. **Settings → Activity log** shows who handled it.
6. As a Supervisor: Patrols shows only their sites; the spreadsheet button needs the reports permission.

_On the real phone (after a new build — voice recording and reminders are new native parts):_

7. Clock in. Home shows "Next patrol in … min". Wait for the reminder (or set the interval to 15 minutes): the phone buzzes "Time to patrol".
8. **Patrol now** → All clear → **SEND PATROL** → "Patrol saved. Well done." Press it again for the same round: "This round was already done."
9. Next round: tap "Door or gate open", write a note, take a photo, record 5 seconds of voice → send. In the admin, the shift shows the note, the photo and a voice note you can play.
10. Airplane mode → do a round → "Saved on the phone…". Signal back → it arrives with the real time.
11. Walk outside the site and tick: the patrol arrives as **Check**. Let a round pass without ticking: within about a minute it shows as missed (red dot); after two misses in a row, an alert appears.
12. A post with checkpoints (Sites → a site → post → **Scan checkpoints**, print the posters): the round asks you to scan each tag; "I can't scan them all" still sends, marked for checking.

---

## Phase 4 — built

**"Done when" (SPEC §18):** tests cover every cheating method with the expected result. ✅ The **cheating matrix** in `apps/api/test/phase4.int.test.ts` sends real signed events through the real API and database (the unlinked / replaced phone rows are in `phase3.int.test.ts`):

| Cheating method                                       | Result                                                                                                          |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Fake-GPS app (mock location)                          | **Refused** (`MOCK_LOCATION`) + push to managers                                                                |
| Another phone / copied login (wrong key or signature) | **Refused** (`BAD_SIGNATURE`)                                                                                   |
| Unlinked or replaced phone                            | **Refused** (`DEVICE_REVOKED` / `DEVICE_NOT_BOUND`)                                                             |
| Phone failed Google's safety check (rooted, emulator) | **Refused** (`INTEGRITY_FAILED`)                                                                                |
| Phone clock changed                                   | **Check** (`CLOCK_TAMPERED`), real time used                                                                    |
| Outside the site boundary                             | **Check** (`OUTSIDE_BOUNDARY`)                                                                                  |
| Two sites too far apart too quickly                   | **Check** (`IMPOSSIBLE_TRAVEL`)                                                                                 |
| Only the post's QR code, weak GPS                     | **Check** (`QR_ONLY`), photo required                                                                           |
| Code from another site / not ours                     | **Check** (`QR_WRONG_SITE` / `QR_INVALID`)                                                                      |
| Maximum strictness without scanning                   | **Check** (`QR_MISSING`)                                                                                        |
| Offline clock-in sent later                           | **OK** with the real (phone-timer) time; after a restart with no way to date it → **Check** (`TIME_UNVERIFIED`) |
| Honest clock-in                                       | **OK** (5% sent to random check)                                                                                |

**Database** (`0004_verification.sql`): `attendance_reviews` and `attendance_overrides` (append-only, RLS, reason rules in the database); events gain `sampled` and the QR result; phones gain the safety-check result; guards gain the registered face photo and its status.

**Shared** (136 tests): the decision table and score (`verdictFor`), location / QR / impossible-travel rules, random check, and `effectiveAttendance()` — the one function that turns clock-ins + checks + fixes into the final times (Phase 6 payroll must use it).

**API**

- Every clock-in now also checks: phone safety result, QR code, impossible travel; random check.
- **Needs checking:** `GET /v1/review-queue` (+ `/count`), `GET /v1/attendance/events/:id`, approve / refuse one (`POST …/review`, reason required to refuse), approve many (`POST /v1/attendance/reviews`, max 100). Supervisors see only their sites.
- **Fix times:** `GET /v1/assignments/:id/attendance`, `POST /v1/assignments/:id/corrections` (owners, admins, ops managers; reason required; ±12 h of the shift; not in the future). The shift status and minutes late / early are recalculated after every event, check and fix.
- **Registered face photo:** `POST /v1/me/reference-photo`, `GET /v1/staff/:id/reference-photo`, approve / refuse. Deleted 30 days after a guard leaves.
- **Phone safety check:** `POST /v1/me/integrity/nonce`, `POST /v1/me/integrity`; Google decoding (STUB until set up).

**Worker:** cleans and stores registered photos; the nightly purge also deletes the photos of guards who left more than 30 days ago.

**Admin** (39 tests, 11 new)

- **Needs checking** in the menu with a count (refreshes every minute; hidden for people who can't check).
- The page: filters (site, reason, problems / random checks), select and **Approve N**, new face photos to approve, and for each clock-in: the photo beside the registered photo, a map with the site and where the guard was, the reasons, earlier checks, **Approve** / **Refuse** (with a reason).
- Guard profile → Clock-ins: the registered photo (approve there too), "Checked: OK / refused" on each clock-in, **Fix times** (app time beside the time used for pay, history of changes) for owners, admins and ops managers.
- Settings → Clock-ins: **Random checks (%)**.

**Guard app** (27 tests, 9 new)

- After setup: **Your face photo** (straight-on, checked on the phone; "Later" allowed, Home reminds; "retake" if a manager refused it).
- **Scan the post's code:** required at Maximum; offered on the weak-GPS screen; "I can't scan it" always continues (a person checks). A code always needs a face photo.
- **Phone safety check** at setup and once a day (Android Play Integrity in the native module; iPhone STUB). Never blocks the guard.
- New words in English, French and Krio (DRAFT).

### Phase 4 manual checklist

_In a browser (with `pnpm dev` running):_

1. `pnpm db:migrate` (adds the Phase 4 tables).
2. **Settings → Clock-ins:** set Random checks to 100 (every good clock-in gets checked, handy for testing) → Save. Set it back to 5 afterwards.
3. Use the simulator or a phone to make a few clock-ins (one outside the boundary). **Needs checking** shows a count; open it.
4. Pick one: the photo, the registered photo and the map show. Press **Refuse** without a reason: refused in plain words. Add a reason → it disappears from the list; the guard's Clock-ins tab says "Checked: refused" and the schedule cell goes back to scheduled if that was the only clock-in.
5. Tick two → **Approve 2**.
6. As an ops manager: guard profile → Clock-ins → **Fix times** → "Set clock-out time" → a time and a reason → Save. "Used for pay" shows the new time marked **Fixed**; the schedule cell shows **Done**. Try a time two days away: refused.
7. As a Supervisor: Needs checking shows only their sites; **Fix times** is not there.
8. **Settings → Activity log** shows the checks, the fix and the photo approval with names and reasons.

_On the real phone (after a new EAS build — the native module changed):_

9. Set up the phone again: after the PIN, the app asks for **Your face photo**. Take it. In the admin, approve it in Needs checking.
10. Set the company to **Maximum**: clocking in asks to scan the post's code (print one: Sites → a site → Print QR posters), then a face photo.
11. Stand where GPS is weak (indoors): the weak-GPS screen offers **Scan the post's code**. The clock-in arrives as **Check** — "Only the post's code proves the place".
12. Optional, once Google is set up (RUNBOOK): a normal phone shows `passed` in `devices.attestation_status`; an emulator `failed` and its clock-ins are refused.

---

## Phase 3 — built (real-phone test pending)

**"Done when" (SPEC §18):** a real low-end Android guard clocks in/out, including in airplane mode, and the first usability test is recorded in `docs/UX_TEST.md`. **The code side is done and tested; the real-phone part needs you** (phone + 5 guards + the first EAS build). Everything a phone does is covered end to end through the real API in `apps/api/test/phase3.int.test.ts`, with real P-256 signatures, offline times across a restart, and selfie upload + stamping.

**Database** (`0003_attendance.sql`)

- `attendance_events`: append-only (no updates or deletes, even for the owner role), RLS, location (PostGIS), trusted time and its source, selfie key + hash, liveness, decision, score, reasons.
- `device_time_anchors` (one per phone per boot), `job_cursors` (nightly photo purge), photo consent on `users`.

**Shared** (107 tests): the signed event format, trusted-time maths, phone-clock check, distance to boundary in metres, version compare, attendance settings.

**API**

- `POST /v1/me/clock`: up to 50 signed events at once (the phone's offline queue). Each is checked on its own: duplicate → `duplicate`; bad signature / unlinked phone / fake GPS → `rejected`; unclear → `flagged` with reasons; otherwise `accepted`. Clock-in marks the shift **On duty** (with minutes late); clock-out marks it **Done** (with minutes early).
- `POST /v1/me/selfies` (signed upload link), `GET /v1/me/today`, `GET /v1/me/help`, `GET /v1/app/config`.
- SOS: stored and pushed (STUB) to owners, admins, ops managers and the site's supervisors.
- Force update (426) for apps older than `MIN_GUARD_APP_VERSION`.
- Admin: `GET /v1/staff/:id/attendance` (with signed photo links, or "deleted" after the retention time), `GET /v1/attendance/sos`.
- Activation now binds the phone's hardware key and records photo consent.

**Worker:** stamps every photo (name, badge, time, site; EXIF removed) and deletes the raw upload; deletes old photos nightly (02:45 UTC).

**Guard app** (18 tests)

- Language picker (English, French, Krio DRAFT), 4-picture guide, 🔊 on every screen (Krio speaks English, D-037).
- Activation: code → PIN twice → photo consent → location and camera explained → hardware key made and sent.
- PIN unlock that works offline (5 tries, then 15 min).
- Home: site, post, shift times, GPS and battery, "N waiting to send / All sent ✓", the giant CLOCK IN / CLOCK OUT button, SOS bar (hold 2 s).
- Clock flow: waits for good GPS (or "send anyway"), live selfie with one random challenge checked on the phone, signed, saved to the phone first, sent when there is signal.
- My Shifts (2 weeks + open shifts to take), Help (supervisor → office phone), My Pay (STUB), force-update screen.
- EAS profiles: development, pilot (APK), production (AAB).

**Admin**

- Guard profile: **Send the app** (8-digit code, WhatsApp and SMS buttons) and a **Clock-ins** tab (photo, OK / Check / Not accepted, reasons in plain words, distance, GPS accuracy, time source, "sent later").
- Schedule cells show **On duty** (amber if late) and **Done**.
- Settings → **Clock-ins**: keep face photos for N days; office help phone.
- Home: red SOS card for the last 24 hours (refreshes every 30 s).

### Phase 3 manual checklist

_In a browser (with `pnpm dev` running):_

1. `pnpm db:migrate` (adds the Phase 3 tables).
2. **Settings → Clock-ins:** set "Keep face photos" to 30 and an office phone → Save. Try 3 days: refused.
3. **Guard profile → Send the app → Make a code.** Check the WhatsApp button opens WhatsApp with the code and a link (the link is a STUB until `NEXT_PUBLIC_GUARD_APP_URL` is set).
4. As a Supervisor: the Clock-ins tab shows only guards of their sites, and **Send the app** is hidden (only owners, admins and ops managers can send it).

_On the real phone (RUNBOOK §2):_

5. Make the Expo account → `eas init` → paste the project id → set the API address in `eas.json` → `eas build --profile pilot --platform android`. If the build fails in the native module, send me the log (it has never been compiled — no Android SDK here).
6. Install, activate, clock in at the site. Admin: Clock-ins shows the stamped photo; Schedule shows **On duty**.
7. Airplane mode → clock out → wait 5 min → airplane mode off → "All sent ✓". Admin: "Sent later (no signal)", "Time checked (phone timer)".
8. Restart the phone while in airplane mode before sending: the time must still be right.
9. Hold SOS for 2 seconds: the red card appears on admin Home; the API log shows `STUB push`.
10. Install a fake-GPS app and turn it on: the clock-in is **Not accepted**.
11. Set `MIN_GUARD_APP_VERSION=9.0.0` on the API: the app shows "Please update the app". Set it back.
12. Run the 5-guard session and fill in `docs/UX_TEST.md`.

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

| Check                                                                                                                                                                                                            | Where     | Result                                                                               |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------ |
| `pnpm format:check`, `lint`, `typecheck` (all turbo tasks) — phase-7                                                                                                                                             | dev PC    | ✅ 2026-12-06                                                                        |
| Unit tests (shared 183 · api 65 · admin 59 · guard 64 · ui-tokens 14 · worker 13 · db 11)                                                                                                                        | dev PC    | ✅ 2026-12-06                                                                        |
| `next build` (admin, incl. `/alerts`, `/settings/alerts`, `/settings/notifications`)                                                                                                                             | dev PC    | ✅ 2026-12-06                                                                        |
| Integration (Testcontainers): DB 263 + API 142 tests, incl. the **ladders simulator** (each step exactly once, crash + restart)                                                                                  | dev PC    | ✅ 2026-12-06                                                                        |
| CI on `phase-7`                                                                                                                                                                                                  | GitHub CI | ✅ run 47694154181 (commit 063783c)                                                  |
| Phase 10 (2026-12-08): format, lint, typecheck ✅ — unit shared 258 · api 67 · admin 90 · worker 19 · db 17 · ui-tokens 14 ✅ — integration DB 416 + API 180 ✅ — admin build ✅ — load tests: docs/LOAD_TEST.md |           |                                                                                      |
| Phase 9 (2026-12-08): unit shared 250 · api 65 · admin 81 · worker 13 · db 16 · ui-tokens 14 ✅ — integration DB 403 + API 175 ✅ — admin build ✅                                                               |           |                                                                                      |
| Phase 6: CI run 47649113085 (commit 0ae7fd6) ✅ — 1,000-guard live map p95 1.5 s                                                                                                                                 |           |                                                                                      |
| Phase 8: CI run 47715331370 (commit 8f91b58) ✅ — local: unit 474, DB integration 350, API integration 161, admin build                                                                                          |           |                                                                                      |
| Phase 5: CI run 47526770758 (commit 997adf5) ✅ — DB 202 + API 103 integration, 1,000-guard patrol simulation                                                                                                    |           |                                                                                      |
| Phase 4: CI run 47498369357 (commit e955ea4) ✅                                                                                                                                                                  |           |                                                                                      |
| Phase 3: CI run 47491771499 (commit 1adda85) ✅                                                                                                                                                                  |           |                                                                                      |
| Guard native module (Kotlin/Swift) compiled                                                                                                                                                                      | EAS       | ⏳ first EAS build, or a local APK once the Android SDK install finishes (slow line) |
| Real phone, airplane mode, 5-guard usability session                                                                                                                                                             | founder   | ⏳                                                                                   |
| Phase 2: CI run 47297303821 (commit 31dec0b) ✅ · local integration 2026-12-04 ✅                                                                                                                                |           |                                                                                      |

## Stubs (STUB-labelled, visible in UI/logs)

| Stub                                                    | Where                                             | Real work in                      |
| ------------------------------------------------------- | ------------------------------------------------- | --------------------------------- |
| Demo seed: no clock-in/location history                 | `packages/db/src/seed/demo.ts`                    | later (simulator covers it)       |
| Tracing (OpenTelemetry); errors → Sentry is built       | `OTEL_EXPORTER_OTLP_ENDPOINT` only warns          | when there are several servers    |
| Online payment (card / mobile-money checkout, links)    | `ManualBillingProvider.paymentLink` → null        | later (manual payments now)       |
| Play Integrity decoding (no Google project yet)         | `INTEGRITY_PROVIDER=none` → `NoIntegrityVerifier` | founder: RUNBOOK setup            |
| iPhone safety check (App Attest)                        | `GuardDeviceModule.swift` throws "not available"  | when iPhones are used             |
| Automatic face matching                                 | not built; `SELFIE_MISMATCH` reserved             | later (people compare now)        |
| NFC checkpoints (incl. NTAG 424 DNA)                    | not built; QR only (D-044, D-050)                 | postponed again (founder)         |
| Krio read-aloud → English voice; Krio text DRAFT        | `apps/guard/src/components/read-aloud-button.tsx` | review before pilot               |
| Guard app download link in "Send the app"               | `NEXT_PUBLIC_GUARD_APP_URL`                       | when the APK/Play link exists     |
| SMS: both companies built, none chosen yet              | `SMS_PROVIDER=console`; skipped in production     | **founder: choose + pay (D-120)** |
| Error tracking needs a project DSN                      | `SENTRY_DSN` empty → errors only in the logs      | founder: free Sentry project      |
| Load test at the SPEC §3 rates not proven               | one PC can't (docs/LOAD_TEST.md)                  | founder: real server, then rerun  |
| Guard push token without EAS project id                 | app logs `STUB: push not registered`              | founder: RUNBOOK §2.1             |
| WhatsApp / Firebase push / browser-alert keys           | console senders until set up                      | founder: RUNBOOK "Alerts"         |
| Payout file in a bank / Orange Money / Afrimoney format | simple CSV / Excel only (D-092)                   | **founder: send a sample**        |
| Payslip and client-report PDFs in French / Krio         | English only (D-094)                              | later                             |
| Patrols on iPhone                                       | Android only for now (D-051)                      | when iPhones are used             |

## Known gaps / decisions to revisit

- **Fixed flaky test (Phase 7, 2026-12-06):** `packages/db/test/phase7.int.test.ts` › "the allowance…" failed in a full run and in CI: the SOS row was due at the database's `now()` (microseconds) while the test ticked at a JS `new Date()` that could fall in the same millisecond, so the SOS was "not due yet". The test now sets an explicit due time; the assertions are unchanged.
- **Not built in Phase 9:** online payment (STUB), companies changing their own plan (they contact the platform), invoice PDFs in French / Krio, taxes / VAT lines (add them by hand as extra lines), credit notes (cancel and re-send instead), automatic currency conversion (each currency needs its own price).
- **Phase 9 test changes:** tests with more than 50 guards put their company on Premium (D-107); the Phase 1 allowance test now starts from the trial plan's 200; the Phase 7 allowance test reads Premium's 5,000 for the demo company. Assertions otherwise unchanged.
- **Not built in Phase 8:** guards asking for leave in the app (the office marks it), sending payslips by WhatsApp, payslip download inside the guard app (on screen only; the office prints the PDF). (The per-contact "stop these emails" switch was built in Phase 10, D-121.)
- **Not built in Phase 10:** a one-click unsubscribe link inside the report email (the contact uses the portal switch), SMS delivery reports, OpenTelemetry traces, a screen for the integrity seals (RUNBOOK §4.6 has the command), the usability round itself (needs people), the load test at full rate (needs a real server).

- An access token stays valid up to 15 minutes after a role change or switch-off (sessions are revoked; refresh then fails).
- The tenant status cache is per API process (15 s), so a suspension takes effect within 15 s.
- The guard app's native module (hardware key, boot clock, face check) has never been compiled; the first EAS build may need small fixes (D-039).
- The worker needs a font installed on the server for the photo stamp (RUNBOOK, Phase 3 section).
- Liveness is a light on-phone check (one random challenge), not proof against a good video replay. Automatic face matching is not built; a person compares the clock-in photo with the registered one.
- A modified app that never reports a safety check stays "not checked" and is not refused (D-040). Revisit after the pilot: refuse phones unchecked for N days.
- A printed QR code is a bearer secret: anyone with a photo of it can scan it. That's why a code always needs a face photo; reprint leaked codes (D-044).
- The impossible-travel speed (150 km/h) is an API-only setting for now (D-046).
- Address search uses public OpenStreetMap Nominatim (1 request a second). Fine for a pilot; switch to a paid geocoder before scale (D-022).
- The schedule grid shows one site at a time (the Today page and Live map show every site).
- Allowances are edited with the salary (Phase 10). They change only with a new salary entry (a new "starts from" date and a reason), like the salary itself.
- One email = one company (D-012).
- `patrol_logs` is not compressed and there is no daily roll-up table yet (D-056). Fine for a pilot; add compression and a roll-up before many companies (about 50 M ticks a year per 1,000 guards).
- With QR checkpoints, the phone only **counts** codes (the codes are secret, so it can't tell which tag is which or show "Back gate ✓"). A wrong or repeated code is caught by the server and the patrol goes to **Check** (`CHECKPOINTS_INCOMPLETE`). A printed code is still a bearer secret (see above). NFC tags (Phase 9) would fix both.
- A second tick in the same round is answered "already done" and not stored, so a photo or note attached to it is dropped (D-058). The guard sees the message.
- The missed-patrol check runs every 60 s, so "on time" detection is within about a minute of a window closing.
- `location_pings` is not compressed either (D-063): about 1 M points a day per 1,000 guards. Fine for a pilot; the Phase 10 load test could not reach scale on one PC, so this is part of the scale plan in docs/LOAD_TEST.md.
- The 1,000-guard latency test writes shifts and stream entries directly (it skips phone sign-in and clock-in); the phone-to-API path is tested with a handful of simulated phones.
- Battery use of tracking (target ≤ 15 % per 12-hour shift) has not been measured on a real phone yet.
- Some phone makers (Tecno, Infinix, Xiaomi…) close background apps anyway; the battery guide helps, and "tracking lost" shows when it happens. Nothing more can be done from the app.
- The demo seed has no clock-in or location history (those need signed phone events); run the simulator for live data.
- Expo push **receipts** are not checked (only the first answer); a phone that silently drops a push still shows "Sent". Revisit with real phones.
- "Send a replacement" needs `schedule.write`, which supervisors don't have by default (D-084).
- `pnpm simulate ladders` adds alerts and shifts to the demo company; re-seed for a clean demo.
- Krio users get WhatsApp messages in English (Meta has no Krio template language).
- The platform message-allowance change uses simple browser prompts (enough for the founder's console).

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

Phase 10 is built (branch `phase-10`); it was the last phase in SPEC §18. Next is going live: the founder pays for and sets up the outside services (go-live list), runs the usability round and repeats the load test on the real server. Online payment stays a STUB until the founder decides on a payment company.
