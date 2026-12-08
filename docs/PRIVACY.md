# Privacy

> Skeleton (Phase 0). Completed in Phase 10, and updated whenever a phase adds new personal data.

This page will explain, in plain words for agencies and their clients:

- **What we collect:** identity, phone, location (only during shifts), selfies/biometrics, voice notes and pay data.
- **Why** we collect each item.
- **How long** it's kept (per-plan or per-tenant retention).
- **Who can see it** (role matrix, SPEC §6).
- **Consent:** versioned consent for location, photo/biometric and voice.
- **Data rights:** export or delete a guard's personal data on request.
- **Storage and security:** private buckets, short-lived signed URLs, TLS and encryption at rest.

**Core promise, enforced in both the app and the server:** location is tracked **only during shifts**, never off duty.

## Location tracking during shifts (Phase 6)

What is built today, so this page can be finished in Phase 10:

- **When:** only after the guard clocks in, and only while the phone shows the "Sharing your location" notice. It stops at clock-out, or 1 hour after the shift's end at the latest, even if the guard forgets to clock out. The server also refuses points from outside a shift, and tells the phone to stop and delete them (DECISIONS D-070).
- **Permission:** the app asks only for "while using the app" location. It never asks for "Allow all the time" (D-061).
- **Consent:** before the first tracked shift the guard sees a screen saying: only while clocked in; their managers see where they are on a map; the phone shows a notice the whole time; it uses some battery; the history is kept 90 days, then deleted. (It does not yet say that the battery level is stored with each point — add that line before the pilot.) The agreed version and date are stored (`tracking_consent_version`, `tracking_consent_at`); a new version asks again.
- **What is stored:** position, accuracy, speed, battery level and whether the phone reported a fake location, per point. Points are kept **90 days**, then deleted automatically. Left-site and tracking-lost events are kept with the shift record.
- **Who can see it:** people with the live-view permission (owners, admins, operations managers; supervisors only for their own sites). Payroll staff and client viewers cannot.
- **Presence checks** ("Are you there?" with a selfie) are off unless the company turns them on.
- **Company switch:** Settings → Shift rules → Tracking can turn tracking off for the whole company; the phones then stop.

## Clock-in photos seen by clients, pay data, the client portal (Phase 8)

What is built today, so this page can be finished in Phase 10:

- **Clients can see clock-in photos.** In the client portal, a client contact sees the name and the clock-in photo of the guards on duty at **their own client's sites only**, unless the company switches names or photos off (Settings → Client portal). Photo links are signed and expire after 10 minutes; photos older than the company's keep-photos period are not shown (DECISIONS D-093).
- **Guards are told and asked again.** The face-photo consent text (version 2) now says: "The client whose site you guard may also see your clock-in photo and your name. Your company can switch this off." New guards agree to it when they set up the phone. Guards who agreed to version 1 see a "Read and agree" card on Home; **until they agree, clients never see their photo** — the server enforces this. The version and date are stored (`photo_consent_version`, `photo_consent_at`) and the agreement is in the activity log.
- **What clients never see:** pay, live locations or routes, phone numbers, guards at other clients' sites, internal alert steps.
- **The daily client report** (a PDF of yesterday, emailed in the morning to each client contact) has guard names (or "Guard 1, Guard 2…" when names are hidden) and **never photos**. The address is stored masked in the message log. To stop it, the company switches it off; a per-contact "stop" switch is not built yet.
- **Client contacts' own data:** name, email, the client they belong to, sign-in records.
- **Pay data:** salary history, pay lines, payslips, advances / loans / bonuses, waivers with their reasons, leave, and payout details (mobile money / bank / cash, provider, account number). Only Owner, Admin and Payroll see other people's pay; supervisors and client contacts never do. A guard sees only their own pay — the method and provider, not the stored account number. Payslips and payroll lines are never edited after a month is closed (fixes are separate correction lines). Exports are in the activity log.
- **Pay questions** a guard sends ("Ask about my pay") are seen by Owner, Admin and Payroll, with the answer.

## Billing data and the support view (Phase 9)

What is built today, so this page can be finished in Phase 10:

- **Usage counts.** Once a day the platform stores, per company: how many guards had a shift, how many guard accounts and sites it has, how much file space it uses, how many WhatsApp/SMS were sent, and when it was last used. **Counts only** — no names, locations or photos. Used for invoices and kept with them.
- **Invoices and payments.** Company name, month, plan, the counts above, amounts, the payment method and reference the platform typed in, and who recorded it. Companies see their own in Settings → Plan & billing; only the platform sees all of them. The invoice PDF is emailed to the company's owners (address stored masked in the message log).
- **Support view ("view as company").** GuardOps support can look at a company's account **read-only**, only with a written reason, for at most an hour. The company sees a banner (who, why, until when) and can end it at once; the owners get an email; it is in the company's activity log; **every page support opens is recorded** in the platform audit log. Support cannot change anything in this view.
- **Paused for non-payment.** The office becomes read-only; nothing is deleted and guards keep working (clock-in, patrols, SOS, tracking during shifts work as before).
- **Platform health.** Request and error counts per minute (no content, no people), kept 3 hours in Redis.
