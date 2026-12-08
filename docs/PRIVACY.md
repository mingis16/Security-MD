# Privacy

Plain-words summary for security companies and their clients: what GuardOps keeps about people, why, for how long, who sees it, and how a guard can get a copy or have it erased. The detailed sections below say exactly how each part works. Last full review: Phase 10 (2026-12-08).

**Core promise, enforced in both the app and the server:** location is tracked **only during shifts**, never off duty.

## What we keep, why, and for how long

| What                                                                  | Why                                        | Kept                                                                                          | Who sees it                                                              |
| --------------------------------------------------------------------- | ------------------------------------------ | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Name, badge number, phone, language, main site, start/end dates       | Run the roster, contact the guard          | While employed; erased on request after leaving (see "Data rights")                           | Office staff of their company (supervisors: their sites only)            |
| Registered face photo                                                 | A person compares it with clock-in photos  | Until replaced; deleted **30 days after the guard leaves**                                    | Owner, admin, operations, supervisors (their sites)                      |
| Clock-in / clock-out records (time, place, checks passed)             | Proof of attendance, and pay               | As long as the company has an account (pay and legal record)                                  | Office staff; the guard sees their own                                   |
| Clock-in photos                                                       | Proof the right person clocked in          | The company's setting, default **90 days** (7–730, capped by the plan), then deleted          | Office staff; client contacts only if allowed and the guard agreed (v2)  |
| Location points during a shift                                        | Live map, "left the site" alerts           | **90 days**, then deleted automatically                                                       | People with live view (not payroll, not clients)                         |
| Patrol ticks                                                          | Proof of patrols                           | **12 months**                                                                                 | Office staff; clients see patrol counts in their reports                 |
| Patrol photos and voice notes                                         | Evidence of a reported problem             | **90 days**                                                                                   | Office staff                                                             |
| Salary, pay lines, payslips, advances, leave, payout account          | Paying the guard correctly                 | As long as the company has an account (labour and tax law); never edited after a month closes | Owner, admin, payroll; the guard sees their own (not the account number) |
| Pay questions and answers                                             | Settle pay disputes                        | With the pay records                                                                          | Owner, admin, payroll; the guard                                         |
| Activity log (who changed what)                                       | Accountability, disputes, security         | Permanent; sealed nightly so changes would show                                               | Owner and admin                                                          |
| Phone details (model, app version, safety-check result, a public key) | Only the guard's own phone can clock in    | While linked                                                                                  | Office staff see the model                                               |
| Messages sent (alerts, emails)                                        | Prove alerts went out; count the allowance | With the company; addresses stored **masked** ("…3456")                                       | Owner, admin                                                             |
| Usage counts per company (no names)                                   | Invoices                                   | With the invoices                                                                             | The company and the platform                                             |
| Backups of the database                                               | Recover from a disaster                    | **14 days** on the server, **35 days** off the server, then deleted                           | The platform operator only                                               |

## Consent

The guard app asks before it collects anything sensitive, in the guard's language, with read-aloud:

- **Face photos** (registered photo and clock-in photos), version 2 since Phase 8 — includes that the client may see the clock-in photo and name.
- **Location during shifts**, before the first tracked shift.
- **WhatsApp messages**, recorded before any WhatsApp is sent.

Each agreement stores its version and date; a new version asks again. A guard who does not agree to location tracking can still clock in (tracking just stays off); clients never see a photo the guard has not agreed to.

## Data rights: a copy, or erasing it (Phase 10, DECISIONS D-119)

A guard asks their company (in person or in writing). The **owner or an admin** opens the guard → **Personal data**:

- **Download data** — one file (JSON) with everything above about that guard: details, consents, phones, salary history, shifts, clock-ins, patrols, location points, leave, adjustments, payslips, pay questions, and links to their photos and voice notes (the links work for 24 hours). Secrets are never included (password / PIN hashes, authenticator, phone keys). The download is in the activity log.
- **Erase data** — only after the guard is **switched off** and **all their pay is final** (every month they worked is closed). The owner types the reason and the guard's badge number. Then:
  - **removed at once:** name (becomes "Erased person"), phone, badge number, email, sign-in (PIN / password / authenticator), payout account, the registered face photo, every clock-in photo, patrol photo and voice note; the phone is unlinked and can no longer sign in; future shifts are cancelled;
  - **kept, because the law and pay disputes need them:** pay records and payslips as they were issued (a payslip shows the name and payout method it was made with), attendance records, and the activity log;
  - **deleted later by the normal rules:** location points (90 days), patrol ticks (12 months), backups (35 days).
  - It cannot be undone, and an erased person cannot be restored. The activity log records who erased, when and why — not the name.

The platform (GuardOps) does not decide on these requests; the security company is responsible for its guards' data. Ask your lawyer which pay and attendance records your country requires you to keep, and for how long.

## Storage and security

- Files (photos, voice notes, PDFs, logos) live in a **private** storage bucket; the app shows them through links that expire after **10 minutes**.
- Everything travels over **HTTPS**; the database and Redis are never reachable from the internet; the storage provider encrypts files at rest.
- Each company sees **only its own data** (row-level security in the database, tested for every table). GuardOps support can only look, with a reason, time-limited and recorded (see "Support view").
- Attendance records and the activity log can't be changed by the app; a nightly **integrity seal** shows any change made straight in the database (D-116).
- The security checklist is in [SECURITY.md](SECURITY.md).

## Location tracking during shifts (Phase 6)

- **When:** only after the guard clocks in, and only while the phone shows the "Sharing your location" notice. It stops at clock-out, or 1 hour after the shift's end at the latest, even if the guard forgets to clock out. The server also refuses points from outside a shift, and tells the phone to stop and delete them (DECISIONS D-070).
- **Permission:** the app asks only for "while using the app" location. It never asks for "Allow all the time" (D-061).
- **Consent:** before the first tracked shift the guard sees a screen saying: only while clocked in; their managers see where they are on a map; the phone shows a notice the whole time; it uses some battery; the history is kept 90 days, then deleted. (It does not yet say that the battery level is stored with each point — add that line before the pilot.) The agreed version and date are stored (`tracking_consent_version`, `tracking_consent_at`); a new version asks again.
- **What is stored:** position, accuracy, speed, battery level and whether the phone reported a fake location, per point. Points are kept **90 days**, then deleted automatically. Left-site and tracking-lost events are kept with the shift record.
- **Who can see it:** people with the live-view permission (owners, admins, operations managers; supervisors only for their own sites). Payroll staff and client viewers cannot.
- **Presence checks** ("Are you there?" with a selfie) are off unless the company turns them on.
- **Company switch:** Settings → Shift rules → Tracking can turn tracking off for the whole company; the phones then stop.

## Clock-in photos seen by clients, pay data, the client portal (Phase 8)

- **Clients can see clock-in photos.** In the client portal, a client contact sees the name and the clock-in photo of the guards on duty at **their own client's sites only**, unless the company switches names or photos off (Settings → Client portal). Photo links are signed and expire after 10 minutes; photos older than the company's keep-photos period are not shown (DECISIONS D-093).
- **Guards are told and asked again.** The face-photo consent text (version 2) now says: "The client whose site you guard may also see your clock-in photo and your name. Your company can switch this off." New guards agree to it when they set up the phone. Guards who agreed to version 1 see a "Read and agree" card on Home; **until they agree, clients never see their photo** — the server enforces this. The version and date are stored (`photo_consent_version`, `photo_consent_at`) and the agreement is in the activity log.
- **What clients never see:** pay, live locations or routes, phone numbers, guards at other clients' sites, internal alert steps.
- **The daily client report** (a PDF of yesterday, emailed in the morning to each client contact) has guard names (or "Guard 1, Guard 2…" when names are hidden) and **never photos**. The address is stored masked in the message log. To stop it, the company switches it off; a per-contact "stop" switch is not built yet.
- **Client contacts' own data:** name, email, the client they belong to, sign-in records.
- **Pay data:** salary history, pay lines, payslips, advances / loans / bonuses, waivers with their reasons, leave, and payout details (mobile money / bank / cash, provider, account number). Only Owner, Admin and Payroll see other people's pay; supervisors and client contacts never do. A guard sees only their own pay — the method and provider, not the stored account number. Payslips and payroll lines are never edited after a month is closed (fixes are separate correction lines). Exports are in the activity log.
- **Pay questions** a guard sends ("Ask about my pay") are seen by Owner, Admin and Payroll, with the answer.

## Billing data and the support view (Phase 9)

- **Usage counts.** Once a day the platform stores, per company: how many guards had a shift, how many guard accounts and sites it has, how much file space it uses, how many WhatsApp/SMS were sent, and when it was last used. **Counts only** — no names, locations or photos. Used for invoices and kept with them.
- **Invoices and payments.** Company name, month, plan, the counts above, amounts, the payment method and reference the platform typed in, and who recorded it. Companies see their own in Settings → Plan & billing; only the platform sees all of them. The invoice PDF is emailed to the company's owners (address stored masked in the message log).
- **Support view ("view as company").** GuardOps support can look at a company's account **read-only**, only with a written reason, for at most an hour. The company sees a banner (who, why, until when) and can end it at once; the owners get an email; it is in the company's activity log; **every page support opens is recorded** in the platform audit log. Support cannot change anything in this view.
- **Paused for non-payment.** The office becomes read-only; nothing is deleted and guards keep working (clock-in, patrols, SOS, tracking during shifts work as before).
- **Platform health.** Request and error counts per minute (no content, no people), kept 3 hours in Redis.
