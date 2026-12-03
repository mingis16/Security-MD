# Load test results

> Skeleton (Phase 0). The k6 scripts live in `infra/k6/`. The full run is in Phase 10, against the SPEC §3 targets.

| Target (SPEC §3)                 | Goal                       | Result | Notes                 |
| -------------------------------- | -------------------------- | ------ | --------------------- |
| Location ingestion               | ≥ 1,000 points/s sustained | —      |                       |
| Patrol ticks                     | ≥ 35/s sustained           | —      |                       |
| Clock-in / patrol API            | p95 < 400 ms               | —      | excludes photo upload |
| Live map latency                 | < 5 s                      | —      |                       |
| Admin pages (5,000-guard tenant) | < 1 s                      | —      |                       |
| Concurrent guards on shift       | 60,000                     | —      |                       |
