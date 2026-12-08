# k6 load tests

Phase 10 (SPEC §3, DECISIONS D-113). Results and the scale plan: [docs/LOAD_TEST.md](../../docs/LOAD_TEST.md).

| Script      | What it does                                                                                                                                        |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `guards.js` | Phones: a warm-up where every phone signs in (device + PIN) and clocks in, then signed location batches, patrol ticks and the live-map lag measure. |
| `admin.js`  | Office people clicking the 16 busiest pages of a 5,000-guard company.                                                                               |
| `lib/`      | `guard.js` signs payloads exactly like the app (ECDSA P-256); `office.js` signs the owner in once and shares the session.                           |

```bash
pnpm db:seed --guards 5000 --sites 750             # a database used only for load tests
RATE_LIMITS=off pnpm --filter @guardops/api start   # and the worker
k6 run -e WARMUP=3m -e DURATION=5m infra/k6/guards.js
k6 run -e POINTS_PER_S=250 -e TICKS_PER_S=9 -e PHONES=300 infra/k6/guards.js   # a 25 % step
k6 run -e USERS=10 -e DURATION=3m infra/k6/admin.js
```

Settings are passed with `-e NAME=value`; each script's header lists them. The demo owner has an authenticator after the first run; pass the secret it prints as `-e MFA_SECRET=…`. Run k6 on a different machine from the server. Never run these against a live server with real companies.
