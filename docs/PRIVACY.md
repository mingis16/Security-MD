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
