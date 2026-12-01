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
