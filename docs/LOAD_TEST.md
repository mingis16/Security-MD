# Load test results

Phase 10 (SPEC §3, §15, §18; DECISIONS D-113, D-115, D-117). Measured 2026-12-08.

## In short

- **Nothing broke and nothing was lost.** No run had a failed request. Every location point sent was stored.
- **The office pages for a 5,000-guard company load in under 1 s for one person**, except the once-a-month **pay preview** (about 1.4 s). With 5 office people clicking at the same moment, most pages stay under 1 s. Home, Pay, Live map, Today and Reports reach 1–1.9 s on their slowest 5 %.
- **The phone-side targets (1,000 location points/s, 35 patrol ticks/s, answers in under 0.4 s, live map within 5 s) could not be shown.** Everything ran on one 4-core PC: the load generator, API, worker, Postgres, Redis and Docker. That PC tops out at roughly **50 location points/s with good typical answer times**. At higher rates Docker Desktop froze twice.
- **The target of 60,000 guards on shift at once cannot be shown on one PC at all.**
- **Before many companies use it,** repeat the same scripts on a production-size server with a separate load machine (see "Scale plan" below). This is on the founder's go-live list.

## Targets

| Target (SPEC §3)                 | Goal                       | Result on the dev PC                                                                                                  | Met?                              |
| -------------------------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| Location ingestion               | ≥ 1,000 points/s sustained | asked 100/s, got ~50/s through (the PC ran out of CPU); median answer 76 ms                                           | ⚠️ not shown (PC too small)       |
| Patrol ticks                     | ≥ 35/s sustained           | asked 4/s, got 2/s through; median answer 116 ms                                                                      | ⚠️ not shown                      |
| Clock-in / patrol API            | p95 < 400 ms               | at 10 % load: clock-in p95 958 ms, patrol tick p95 2.3 s (medians 315 ms / 116 ms)                                    | ❌ on this PC                     |
| Live map latency                 | < 5 s                      | p95 6.4 s at 10 % load (median 4.0 s). Phase 6: p95 1.5 s for 1,000 guards when the PC was not also faking the phones | ⚠️ met in Phase 6, not under load |
| Admin pages (5,000-guard tenant) | < 1 s                      | 1 person: all < 0.5 s except pay preview 1.4 s. 5 people at once: most < 1 s, five pages 1–1.9 s (p95)                | ✅ 1 person · ⚠️ 5 at once        |
| Concurrent guards on shift       | 60,000                     | not attempted                                                                                                         | ⚠️ needs real servers             |
| Lost data                        | none                       | 0 failed requests; points kept = points sent in every run                                                             | ✅                                |

## Set-up

- **Machine:** one Windows 11 PC, 4 CPU cores, 8 GB memory. Docker Desktop (WSL2) runs Postgres 17 (Timescale + PostGIS), Redis and the k6 container. The API and the worker run as Node processes on the same PC.
- **Data:** a separate database, `guardops_load` (the founder's dev database was not touched). It holds the demo company with **5,000 guards and 750 sites** (`pnpm db:seed --guards 5000 --sites 750`), about **129,000 shifts last month** and two months of history, and phone keys for every guard (`.sim/load-keys.json`, git-ignored). The API ran with `RATE_LIMITS=off` (1,000 phones sign in from one address) and `LOG_LEVEL=warn`.
- **Scripts:** `infra/k6/guards.js` (phones: sign in with device + PIN, clock in, signed location batches, patrol ticks, one office browser timing the live map over its WebSocket) and `infra/k6/admin.js` (office people clicking the 16 busiest pages). See `infra/k6/README.md`.

## Runs

### 1. Office pages, one person (pages timed one after another)

Warm cache, median of 5 calls, after the fixes below.

| Page                       | ms    | Size   |
| -------------------------- | ----- | ------ |
| Sign-in check (`me`)       | 28    | 4 KB   |
| Home numbers               | 367   |        |
| Today                      | 302   | 25 KB  |
| Live map                   | 378   | 1.0 MB |
| Staff (50 a page) / search | 32    | 15 KB  |
| Sites (all 750)            | 81    | 941 KB |
| Schedule (one site, week)  | 29    | 18 KB  |
| Alerts                     | 33    | 49 KB  |
| Patrols                    | 16    | 34 KB  |
| Reports, week by site      | 157   | 184 KB |
| Reports, month by guard    | 300   | 1.2 MB |
| Pay, closed month          | 226   | 2.5 MB |
| Pay, this month            | 379   | 2.8 MB |
| **Pay preview (close)**    | 1,382 |        |
| Review queue               | 19    | 4 KB   |
| Plan & billing             | 31    | 2 KB   |
| Activity log               | 15    | 17 KB  |

The pay preview works out every guard's month (5,000 people, about 150,000 shifts) to show what closing would produce. It is a once-a-month action, so 1.4 s is accepted.

### 2. Office pages, 5 people at once (`admin.js`, 2 minutes)

| Page           | median ms (after) | p95 ms, before → after the preview fix |
| -------------- | ----------------- | -------------------------------------- |
| Pay preview    | 2,122             | 7,411 → **3,303**                      |
| Home numbers   | 778               | 976 → 1,845 \*                         |
| Pay            | 774               | 1,801 → 1,656                          |
| Live map       | 870               | 1,083 → 1,287 \*                       |
| Today          | 521               | 742 → 1,086 \*                         |
| Reports        | 263               | 1,080 → 1,007                          |
| Review queue   | 20                | 2,266 → **33**                         |
| Plan & billing | 29                | 2,201 → **82**                         |
| Activity log   | 19                | 921 → **210**                          |
| Other 7 pages  | < 60              | < 600                                  |

0 failed requests in both runs. Before the fix, 5 people opening the pay preview each started their own 5,000-guard calculation. That held up the API, so even tiny pages waited 2 s. Now they share one calculation (see "Query tuning"). \* The "after" run did 20 % more page views in the same 2 minutes, so the busier pages got a little slower. Both runs share the 4 cores with Postgres, the worker and k6.

(A first attempt showed 86 % failures. That was a bug in the test script: k6 empties each user's cookies every round, so they were signed out from round 2. The script was fixed in `infra/k6/lib/office.js`.)

### 3. Phones at 25 % of the target rate, no warm-up

250 points/s and 9 ticks/s asked, 300 phones, all signing in and clocking in at the same moment.

- Clock-in p95 33 s, location uploads p95 13.8 s, live map p95 14 s.
- Only 40 points/s got through; 6,963 planned requests could not even start.
- 0 failed requests; every point sent was stored.
- **What it showed:** 300 phones signing in at once is the worst moment. Each sign-in checks a PIN with a deliberately slow hash, and each clock-in checks a signature and the photo rules. On 4 shared cores that piles up. The script now has a warm-up (sign-ins spread over 2–3 minutes, like a real shift change), and only the steady part is judged.

### 4. Phones at 10 %, with warm-up (k6 limited to 1 CPU)

100 points/s and 4 ticks/s asked, 100 phones, 2-minute warm-up, then 3 minutes steady.

| Measure            | median | p95    | Goal     |
| ------------------ | ------ | ------ | -------- |
| Location upload    | 76 ms  | 1.7 s  | < 400 ms |
| Patrol tick        | 116 ms | 2.3 s  | < 400 ms |
| Clock-in (warm-up) | 315 ms | 958 ms | < 400 ms |
| Live map lag       | 4.0 s  | 6.4 s  | < 5 s    |

- 0 failed requests of 5,282.
- 16,596 points sent and 16,596 kept, but only about 50/s of the 100/s asked. k6, held to one core, could not start enough phones, and the rest of the PC was busy with the API, worker and database.
- **What it showed:** typical answers are fast; the slow 5 % is the PC queueing work.

### 5. Full rate (1,000 points/s) and 25 % with warm-up

Both runs froze Docker Desktop (Postgres, Redis and k6 all stopped answering) and it had to be restarted. **No result.** This is the PC's limit, not a fault found in GuardOps, but it means the full rate must be tested elsewhere.

## Query tuning (D-117)

| Found                                                                                                                                               | Change                                                                                                                                                         | Effect                                                                                                                                               |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Closing or previewing pay for 5,000 guards **failed**: about 150,000 shift ids went into one query as separate values, over Postgres' 65,535 limit. | Long id lists are sent as one array value (`= ANY($1::uuid[])`, `anyUuid()`), D-115.                                                                           | Works for any company size.                                                                                                                          |
| Several office people opening the pay preview together each started a 5,000-guard calculation, holding up every other page.                         | Previews in progress (or finished in the last 5 s) are shared per company and month. Closing a month always works it out afresh and clears the shared preview. | Pay preview p95 7.4 s → 3.3 s with 5 people; other pages' p95 2.2 s → under 0.25 s.                                                                  |
| Pay looked up each shift's leave by scanning **every** leave row of the month (150,000 shifts × all leave).                                         | Leave grouped per guard first.                                                                                                                                 | Not measurable here (the load data has no leave). It matters for real companies with many leave days; the pay tests give the same results as before. |
| The pay query's sort spills about 4 MB to disk per worker (`EXPLAIN ANALYZE` below).                                                                | **None.** A larger `work_mem` (16 MB) keeps it in memory but stops Postgres from splitting the work across cores, and that was slower (245 → 340–450 ms).      | Left as is.                                                                                                                                          |

`EXPLAIN (ANALYZE, BUFFERS)` of the pay inputs query, last month, 5,000 guards (128,571 shifts):

```
work_mem 4 MB (default)                         work_mem 16 MB
Gather Merge, 2 workers                         Sort (one process)
  Sort, external merge, Disk ~4 MB each           quicksort, Memory 15 MB
  Parallel Seq Scan on shift_assignments        Seq Scan on shift_assignments
Execution 239–256 ms                            Execution 341–452 ms
```

Sorting by guard first instead of by time was also tried; it made no difference, so the original order stays. The live office queries (Today, Home numbers, Live map) take 200–450 ms because each reads every on-duty shift of a 5,000-guard company. That is fine at this size; they are the first candidates for a summary table if a company grows much bigger.

## Gaps and scale plan

What this PC could not prove, and how to prove it before there are many companies:

1. **Rent a server like production** (8 cores / 16 GB is a sensible start) and a **separate machine for k6** (4 cores). The load generator and the server must not share CPU.
2. Restore a copy of the 5,000-guard load database there. Never use the live database with real companies.
3. Run `guards.js` in steps: 25 % → 50 % → 100 % of the SPEC rates (`-e POINTS_PER_S=250 … 1000`, `-e TICKS_PER_S=9 … 35`, `-e PHONES=300 … 1000`). Run `admin.js` with 10 and 30 office users. Keep each step's summary file and add the results here.
4. **If a step misses its target**, try these in order:
   - **More API and worker copies** behind Caddy. Both are stateless (`docker compose up --scale api=3 --scale worker=2`). PIN checks at sign-in and signature checks at clock-in use CPU, and the copies share that work.
   - **PgBouncer** in front of Postgres once there are more than about 4 API copies.
   - **Compress `location_pings`** (Timescale compression after 7 days, D-063) and add the daily patrol roll-up (D-056). These cut disk and memory once there are months of history.
   - **Managed Postgres and Redis** with more memory, then read replicas for reports.
   - A summary table for the Today / Home numbers queries if they pass 1 s.
5. **60,000 guards on shift** is many times what was tested here. Expect several API copies, a dedicated database server and Timescale compression. Run the same scripts with more phones; each run needs a seed with that many guards and phone keys.

## How to repeat

```bash
pnpm db:seed --guards 5000 --sites 750            # once, into a database used only for this
RATE_LIMITS=off pnpm --filter @guardops/api start  # plus the worker
k6 run -e WARMUP=3m -e DURATION=5m infra/k6/guards.js
k6 run -e USERS=10 -e DURATION=3m infra/k6/admin.js
```

`MFA_SECRET` is needed once the demo owner has an authenticator (the first run prints it). On Windows, k6 can run in Docker: `docker run --rm --cpus=1 -v "<repo>:/work" -w /work/infra/k6 grafana/k6 run -e API_URL=http://host.docker.internal:4000 …`. Never point these scripts at a live server with real companies.
