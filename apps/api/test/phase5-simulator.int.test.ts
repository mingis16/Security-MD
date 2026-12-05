/**
 * Phase 5 "done when": the simulator runs 1,000 guards patrolling with correct counts.
 *
 * The simulator (tools/simulator) plans an 8-hour shift for each guard — on-time, late, skipping,
 * offline (everything arrives after the shift), double-tapping, wandering outside the site, arriving
 * late — and works out on its own what should be counted. Here the plan is played into the real patrol
 * engine on real Postgres/Timescale: ticks in time order (25 at a time, so double taps really race),
 * the missed-patrol sweep every 5 simulated minutes, then the offline backlog. Every guard's numbers
 * must match exactly. SIM_GUARDS overrides the number of guards (default 1,000).
 *
 * Needs Docker (hard failure in CI).
 */
import { MemoryDueIndex, patrolMember, processDuePatrols, schema, withTenant } from "@guardops/db";
import {
  circlePolygon,
  type EffectiveAttendance,
  type GuardEventPayload,
  TenantSettings,
} from "@guardops/shared";
import { planPatrols, type SimGuard } from "@guardops/simulator/patrols";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PatrolsService } from "../src/patrols/patrols.service.js";
import { JobQueue, type MemoryJobQueue } from "../src/queue/job-queue.js";
import { TenantDb } from "../src/tenancy/tenant-db.service.js";
import { client, dockerAvailable, type Stack, startStack } from "./support/harness.js";

const hasDocker = dockerAvailable();
if (!hasDocker) {
  if (process.env.CI) throw new Error("Docker is required for integration tests in CI.");
  console.warn("\n⚠️  SKIPPING Phase 5 simulator test: Docker is not available on this machine.\n");
}

const GUARDS = Number(process.env.SIM_GUARDS ?? 1000);
const SITE: [number, number] = [-13.2317, 8.4657];
const OUTSIDE: [number, number] = [SITE[0] + 0.00545, SITE[1]];
const MIN = 60_000;
const CONCURRENCY = 25;

async function inBatches<T>(items: T[], size: number, fn: (x: T) => Promise<void>) {
  for (let i = 0; i < items.length; i += size) await Promise.all(items.slice(i, i + size).map(fn));
}

describe.skipIf(!hasDocker)(`Phase 5 simulator: ${GUARDS} guards patrolling`, () => {
  let stack: Stack;
  let tenantId = "";
  let siteId = "";
  let settings: TenantSettings;
  let patrols: PatrolsService;
  let tenantDb: TenantDb;
  let queue: MemoryJobQueue;
  const index = new MemoryDueIndex();
  let plan: SimGuard[] = [];
  /** guard index → ids */
  const ids: { guardId: string; assignmentId: string }[] = [];
  const results = { accepted: 0, rejected: 0, duplicate: 0, flagged: 0, other: 0 };
  let S = 0;
  let E = 0;

  beforeAll(async () => {
    stack = await startStack();
    const api = client(stack);
    tenantDb = stack.app.get(TenantDb);
    patrols = stack.app.get(PatrolsService);
    queue = stack.app.get(JobQueue) as MemoryJobQueue;
    const c = await api.newCompany("Simulated Security", "owner@sim.test");
    tenantId = c.tenantId;
    const company = await api.get(c.owner, "/v1/company").expect(200);
    const s = structuredClone(company.body.settings);
    s.patrols = {
      ...s.patrols,
      enabled: true,
      intervalMinutes: 30,
      earlyWindowMinutes: 5,
      graceMinutes: 10,
      alertAfterMissed: 2,
      mode: "tick",
    };
    await api.send(c.owner, "put", "/v1/company/settings", s).expect(200);
    settings = TenantSettings.parse(s);
    siteId = (
      await api
        .send(c.owner, "post", "/v1/sites", {
          name: "Simulated Port",
          boundary: circlePolygon(SITE, 80),
          radiusM: 80,
        })
        .expect(201)
    ).body.id;

    // A shift that finished an hour ago, so every tick is in the past.
    S = Math.floor((Date.now() - 9 * 3600_000) / MIN) * MIN;
    E = S + 8 * 3600_000;
    plan = planPatrols({
      guards: GUARDS,
      seed: 20261205,
      config: {
        startAt: new Date(S),
        endAt: new Date(E),
        intervalMinutes: 30,
        earlyWindowMinutes: 5,
        graceMinutes: 10,
      },
    });

    // Guards, shifts and assignments in bulk (the schedule itself is tested in Phase 2).
    const guards = await stack.admin.query<{ id: string }>(
      `INSERT INTO users (id, tenant_id, role, full_name)
       SELECT gen_random_uuid(), $1, 'GUARD', 'Sim guard ' || g FROM generate_series(1, $2) g
       RETURNING id`,
      [tenantId, GUARDS],
    );
    const rows = await stack.admin.query<{ guard_id: string; assignment_id: string }>(
      `WITH g AS (SELECT unnest($4::uuid[]) AS guard_id),
            s AS (INSERT INTO shifts (id, tenant_id, site_id, start_at, end_at)
                  SELECT gen_random_uuid(), $1, $2, $3::timestamptz, $3::timestamptz + interval '8 hours'
                  FROM g RETURNING id),
            pairs AS (SELECT s.id AS shift_id, g.guard_id
                      FROM (SELECT id, row_number() OVER () AS n FROM s) s
                      JOIN (SELECT guard_id, row_number() OVER () AS n FROM g) g USING (n))
       INSERT INTO shift_assignments (id, tenant_id, shift_id, guard_id, start_at, end_at, status)
       SELECT gen_random_uuid(), $1, shift_id, guard_id, $3::timestamptz,
              $3::timestamptz + interval '8 hours', 'on_duty'
       FROM pairs RETURNING guard_id, id AS assignment_id`,
      [tenantId, siteId, new Date(S).toISOString(), guards.rows.map((r) => r.id)],
    );
    const byGuard = new Map(rows.rows.map((r) => [r.guard_id, r.assignment_id]));
    for (const g of guards.rows) ids.push({ guardId: g.id, assignmentId: byGuard.get(g.id)! });
    expect(ids).toHaveLength(GUARDS);
  }, 600_000);

  afterAll(async () => {
    await stack?.stop();
  });

  const tick = async (g: SimGuard, t: SimGuard["ticks"][number]) => {
    const { guardId, assignmentId } = ids[g.index]!;
    const [lon, lat] = t.outside ? OUTSIDE : SITE;
    const body: GuardEventPayload = {
      v: 1,
      id: crypto.randomUUID(),
      type: "PATROL",
      deviceId: guardId,
      assignmentId,
      clientTime: t.at.toISOString(),
      clock: { bootId: "sim", elapsedMs: 1_000_000 },
      location: { lat, lon, accuracyM: 10, fixTime: t.at.getTime(), mocked: false },
      selfie: null,
      offline: t.offline,
      appVersion: "1.1.0",
      patrol: {
        slotHint: null,
        issues: [],
        note: null,
        checkpoints: [],
        photo: null,
        voice: null,
      },
    };
    const r = await tenantDb.run(tenantId, (tx) =>
      patrols.ingestTick(tx, tenantId, guardId, {
        body,
        signed: { payload: JSON.stringify(body), signature: "simulated" },
        reasons: new Set(),
        trusted: { time: t.at, source: t.offline ? "monotonic_anchor" : "server" },
        now: new Date(),
        deviceId: guardId,
        company: { settings },
      }),
    );
    if (r.status in results) results[r.status as keyof typeof results]++;
    else results.other++;
  };

  it("every guard's counts match the simulator exactly", async () => {
    const t0 = Date.now();
    // Clock-ins (what CorrectionsService.recompute does after a CLOCK_IN).
    await inBatches(plan, CONCURRENCY, async (g) => {
      const { guardId, assignmentId } = ids[g.index]!;
      const effective = { clockIn: { time: g.clockIn }, clockOut: null } as EffectiveAttendance;
      await tenantDb.run(tenantId, (tx) =>
        patrols.sync(
          tx,
          {
            id: assignmentId,
            tenantId,
            guardId,
            siteId,
            postId: null,
            startAt: new Date(S),
            endAt: new Date(E),
          },
          effective,
          settings,
        ),
      );
    });
    for (const w of queue.patrolWatches.splice(0))
      await index.add(patrolMember(w.tenantId, w.assignmentId), new Date(w.at));
    expect(index.items.size).toBe(GUARDS);

    // Play the shift: online ticks in time order, the sweep every 5 simulated minutes.
    const online = plan
      .flatMap((g) => g.ticks.filter((t) => !t.offline).map((t) => ({ g, t })))
      .sort((a, b) => a.t.at.getTime() - b.t.at.getTime());
    let cursor = 0;
    let sweeps = 0;
    let slowestSweepMs = 0;
    let missedAlerts = 0;
    for (let now = S; now <= E + 30 * MIN; now += 5 * MIN) {
      const batch: typeof online = [];
      while (cursor < online.length && online[cursor]!.t.at.getTime() <= now)
        batch.push(online[cursor++]!);
      await inBatches(batch, CONCURRENCY, ({ g, t }) => tick(g, t));
      const s0 = Date.now();
      const r = await processDuePatrols(stack.appDb, index, new Date(now));
      slowestSweepMs = Math.max(slowestSweepMs, Date.now() - s0);
      expect(r.failed).toBe(0);
      missedAlerts += r.alerts.length;
      sweeps++;
    }
    expect(cursor).toBe(online.length);
    // Everything is closed: nothing left to watch.
    expect(index.items.size).toBe(0);

    // The offline phones come back and send their queues (after the slots were marked missed).
    const offline = plan.flatMap((g) => g.ticks.filter((t) => t.offline).map((t) => ({ g, t })));
    await inBatches(offline, CONCURRENCY, ({ g, t }) => tick(g, t));

    // Compare every guard.
    const rows = await withTenant(stack.appDb, tenantId, (tx) =>
      tx.select().from(schema.patrolStatus).where(eq(schema.patrolStatus.siteId, siteId)),
    );
    const byAssignment = new Map(rows.map((r) => [r.assignmentId, r]));
    const wrong: string[] = [];
    for (const g of plan) {
      const row = byAssignment.get(ids[g.index]!.assignmentId);
      const got = row && {
        completed: row.completedCount,
        onTime: row.onTimeCount,
        late: row.lateCount,
        missed: row.missedCount,
      };
      const want = {
        completed: g.expected.completed,
        onTime: g.expected.onTime,
        late: g.expected.late,
        missed: g.expected.missed,
      };
      if (JSON.stringify(got) !== JSON.stringify(want))
        wrong.push(
          `#${g.index} ${g.behaviour}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`,
        );
    }
    expect(wrong.slice(0, 10)).toEqual([]);

    const want = plan.reduce(
      (a, g) => ({
        ticks: a.ticks + g.ticks.length,
        completed: a.completed + g.expected.completed,
        refused: a.refused + g.expected.refused,
        duplicates: a.duplicates + g.expected.duplicates,
      }),
      { ticks: 0, completed: 0, refused: 0, duplicates: 0 },
    );
    expect(results.accepted).toBe(want.completed);
    expect(results.rejected).toBe(want.refused);
    expect(results.duplicate).toBe(want.duplicates);
    expect(results.flagged + results.other).toBe(0);

    // Every tick that reached the server is stored (refused ones too); duplicates are not.
    const [logs] = await withTenant(stack.appDb, tenantId, (tx) =>
      tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM patrol_logs`),
    ).then((r) => r.rows);
    expect(logs!.n).toBe(want.ticks - want.duplicates);

    // Missed-patrol alerts: never for guards who did every round on time.
    const alerted = await withTenant(stack.appDb, tenantId, (tx) =>
      tx
        .select({ guardId: schema.alerts.guardId })
        .from(schema.alerts)
        .where(eq(schema.alerts.kind, "patrol_missed")),
    );
    expect(alerted).toHaveLength(missedAlerts);
    const alertedGuards = new Set(alerted.map((a) => a.guardId));
    for (const g of plan) {
      const id = ids[g.index]!.guardId;
      if (g.behaviour === "diligent" || g.behaviour === "double_tapper")
        expect(alertedGuards.has(id)).toBe(false);
    }

    // eslint-disable-next-line no-console -- the run's figures go in the test output on purpose
    console.log(
      `simulated ${GUARDS} guards: ${want.ticks} ticks, ${sweeps} sweeps (slowest ${slowestSweepMs} ms), ` +
        `${missedAlerts} missed-patrol alerts, ${Math.round((Date.now() - t0) / 1000)} s`,
    );
  }, 900_000);
});
