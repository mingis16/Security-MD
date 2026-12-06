/**
 * `pnpm simulate ladders` — the Phase 7 "done when" proof (spec §14): late, absent, missed-patrol and
 * SOS ladders each fire every step exactly once, even when the worker restarts and even when it dies
 * between saving the messages and sending them.
 *
 * It plays ~2 hours on a simulated clock in a few seconds: four scenario guards get a shift starting
 * now in the demo company (made with `pnpm db:seed`), then the REAL scheduler tick (`runSchedulerTick`,
 * the same function the worker runs every minute) is called once per simulated minute. Instead of
 * WhatsApp / email, a recording sender keeps every message. The run:
 *
 *   minute  3  the SOS guard presses SOS (same function the API calls)
 *   minute  5  "late" for the late guard and the absent guard → push to each guard
 *   minute 14  a supervisor acknowledges the SOS (repeats stop)
 *   minute 15  late step 2 → supervisor … the worker DIES after saving, before sending
 *   minute 16  a new worker starts; at minute 17 it sends what was left (once)
 *   minute 25  the patrol guard misses a round (the real patrol detector) → supervisor, +30 ops
 *   minute 35  late step 3 → ops manager and owner
 *   minute 40  the late guard clocks in ("late" closes)
 *   minute 120 the absent guard is marked absent → supervisor and ops manager
 */
import {
  createDb,
  type Db,
  markSent,
  MemoryDueIndex,
  newId,
  type Outgoing,
  processDuePatrols,
  raiseSos,
  runSchedulerTick,
  withTenant,
} from "@guardops/db";
import { countingRange, slotCount, slotsToBits } from "@guardops/shared";
import pg from "pg";

const MIN = 60_000;

export interface LadderOptions {
  /** App role (row-level security on), like the worker's DATABASE_URL. */
  appUrl: string;
  /** Platform role, like the worker's DATABASE_PLATFORM_URL (also used to set the scenario up). */
  platformUrl: string;
  tenantId: string;
  minutes?: number;
  crashAtMinute?: number;
  restartAtMinute?: number;
  log?: (line: string) => void;
}

export interface SentMessage {
  minute: number;
  worker: number;
  logId: string;
  alertId: string | null;
  kind: string | null;
  assignmentId: string | null;
  step: number | null;
  userId: string;
  channel: string;
  title: string;
}

export interface LadderScenario {
  base: Date;
  supervisorId: string;
  opsId: string;
  ownerIds: string[];
  guards: Record<"late" | "absent" | "patrol" | "sos", { guardId: string; assignmentId: string }>;
}

export interface LadderReport {
  scenario: LadderScenario;
  sent: SentMessage[];
  /** Ticks where the worker saved but did not send (the crash). */
  dropped: number;
  ticks: number;
  errors: string[];
}

const ALL = { push: true, webpush: true, whatsapp: true, sms: true, email: true };

/** Four guards with a shift starting now, a supervisor for their site and an ops manager. */
async function setUp(pool: pg.Pool, tenantId: string, base: Date): Promise<LadderScenario> {
  const q = <R extends pg.QueryResultRow = Record<string, unknown>>(
    sql: string,
    p: unknown[] = [],
  ) => pool.query<R>(sql, p);
  const site = (
    await q<{ id: string }>(
      `select id from sites where tenant_id = $1 and deleted_at is null order by name limit 1`,
      [tenantId],
    )
  ).rows[0];
  if (!site) throw new Error("No site in this company — run `pnpm db:seed` first.");
  const guards = (
    await q<{ id: string }>(
      `select id from users where tenant_id = $1 and role = 'GUARD' and status = 'active'
         and deleted_at is null order by full_name limit 4`,
      [tenantId],
    )
  ).rows;
  if (guards.length < 4) throw new Error("Need 4 guards in this company.");
  const end = new Date(base.getTime() + 8 * 3600_000);
  // Today's other bookings of these four step aside so the scenario is the only thing happening.
  await q(
    `update shift_assignments set status = 'cancelled'
      where tenant_id = $1 and guard_id = any($2) and end_at > $3 and start_at < $4
        and status not in ('cancelled', 'replaced')`,
    [tenantId, guards.map((g) => g.id), new Date(base.getTime() - 12 * 3600_000), end],
  );
  const roles = ["late", "absent", "patrol", "sos"] as const;
  const out = {} as LadderScenario["guards"];
  for (const [i, role] of roles.entries()) {
    const guardId = guards[i]!.id;
    const [shiftId, assignmentId] = [newId(), newId()];
    await q(
      `insert into shifts (id, tenant_id, site_id, start_at, end_at, notes)
       values ($1, $2, $3, $4, $5, 'ladder simulation')`,
      [shiftId, tenantId, site.id, base, end],
    );
    await q(
      `insert into shift_assignments (id, tenant_id, shift_id, guard_id, start_at, end_at)
       values ($1, $2, $3, $4, $5, $6)`,
      [assignmentId, tenantId, shiftId, guardId, base, end],
    );
    await q(`update users set home_site_id = $1 where id = $2`, [site.id, guardId]);
    // The app's push token (the guard app registers it on sign-in).
    const dev = await q(
      `update devices set push_token = $1, push_token_at = now()
        where tenant_id = $2 and user_id = $3 and revoked_at is null returning id`,
      [`ExponentPushToken[sim${guardId.slice(-12)}]`, tenantId, guardId],
    );
    if (!dev.rowCount)
      await q(
        `insert into devices (id, tenant_id, user_id, platform, push_token, push_token_at)
         values ($1, $2, $3, 'android', $4, now())`,
        [newId(), tenantId, guardId, `ExponentPushToken[sim${guardId.slice(-12)}]`],
      );
    out[role] = { guardId, assignmentId };
  }
  // The patrol and SOS guards clocked in; the patrol guard has rounds every 15 min (as the clock-in
  // would have set up).
  const p = out.patrol;
  await q(`update shift_assignments set status = 'on_duty' where id = any($1)`, [
    [p.assignmentId, out.sos.assignmentId],
  ]);
  const cfg = {
    startAt: base,
    endAt: end,
    intervalMinutes: 15,
    earlyWindowMinutes: 5,
    graceMinutes: 5,
  };
  const range = countingRange(cfg, base, null);
  const zero = slotsToBits([]);
  await q(
    `insert into patrol_status (assignment_id, tenant_id, guard_id, site_id, start_at, end_at,
       interval_min, early_min, grace_min, mode, note_rule, alert_after, slot_count, first_slot,
       last_slot, expected_count, completed_slots, late_slots, missed_slots)
     values ($1, $2, $3, $4, $5, $6, 15, 5, 5, 'tick', 'optional', 1, $7, $8, $9, $10, $11, $11, $11)`,
    [
      p.assignmentId,
      tenantId,
      p.guardId,
      site.id,
      base,
      end,
      slotCount(cfg),
      range.first,
      range.last,
      Math.max(0, range.last - range.first + 1),
      zero,
    ],
  );
  const staff = async (role: string, name: string, phone: string) => {
    const id = newId();
    await q(
      `insert into users (id, tenant_id, role, full_name, phone, email, whatsapp_opt_in_at)
       values ($1, $2, $3, $4, $5, $6, now())`,
      [id, tenantId, role, name, phone, `${role.toLowerCase()}.${id.slice(-8)}@sim.guardops.test`],
    );
    return id;
  };
  const supervisorId = await staff("SUPERVISOR", "Sim Supervisor", `+2327${id7()}`);
  await q(
    `insert into user_site_scopes (id, tenant_id, user_id, site_id) values ($1, $2, $3, $4)`,
    [newId(), tenantId, supervisorId, site.id],
  );
  const opsId = await staff("OPS_MANAGER", "Sim Ops Manager", `+2327${id7()}`);
  const ownerIds = (
    await q<{ id: string }>(
      `select id from users where tenant_id = $1 and role = 'OWNER' and status = 'active'
         and deleted_at is null`,
      [tenantId],
    )
  ).rows.map((r) => r.id);
  return { base, supervisorId, opsId, ownerIds, guards: out };
}

const id7 = () => String(Math.floor(1_000_000 + Math.random() * 8_999_999));

/** One "worker": sends through a recording sender, or drops everything when it is about to die. */
class SimWorker {
  dropping = false;
  constructor(
    readonly n: number,
    private readonly appDb: Db,
    private readonly platform: pg.Pool,
    private readonly sent: SentMessage[],
    private readonly minute: () => number,
  ) {}

  async deliver(tenantId: string, outgoing: Outgoing[]) {
    if (this.dropping) return { sent: 0, failed: 0 };
    const ids = outgoing.flatMap((o) => o.logIds);
    const rows = ids.length
      ? (
          await this.platform.query<{
            id: string;
            alert_id: string | null;
            step: number | null;
            kind: string | null;
            assignment_id: string | null;
          }>(
            `select l.id, l.alert_id, l.step, a.kind, a.assignment_id from notifications_log l
               left join alerts a on a.id = l.alert_id where l.id = any($1)`,
            [ids],
          )
        ).rows
      : [];
    const byId = new Map(rows.map((r) => [r.id, r]));
    await withTenant(this.appDb, tenantId, async (tx) => {
      for (const o of outgoing) {
        for (const logId of o.logIds) {
          const r = byId.get(logId);
          this.sent.push({
            minute: this.minute(),
            worker: this.n,
            logId,
            alertId: r?.alert_id ?? null,
            kind: r?.kind ?? null,
            assignmentId: r?.assignment_id ?? null,
            step: r?.step ?? null,
            userId: o.userId,
            channel: o.channel,
            title: o.message.title,
          });
        }
        await markSent(tx, o.logIds, { ok: true, providerId: `sim-${o.digestId}` }, simNow);
      }
    });
    return { sent: outgoing.length, failed: 0 };
  }
}

let simNow = new Date();

export async function runLadders(o: LadderOptions): Promise<LadderReport> {
  const log = o.log ?? (() => undefined);
  const minutes = o.minutes ?? 125;
  const crashAt = o.crashAtMinute ?? 15;
  const restartAt = o.restartAtMinute ?? 16;
  const platform = new pg.Pool({ connectionString: o.platformUrl, max: 2 });
  const app = createDb({ connectionString: o.appUrl, max: 4 });
  const plat = createDb({ connectionString: o.platformUrl, max: 2 });
  const base = new Date(Math.floor(Date.now() / MIN) * MIN);
  const sent: SentMessage[] = [];
  const errors: string[] = [];
  let minute = 0;
  let dropped = 0;
  let ticks = 0;
  try {
    const sc = await setUp(platform, o.tenantId, base);
    log(`scenario ready: 4 guards on shift from ${base.toISOString()}`);
    const patrolIndex = new MemoryDueIndex();
    await patrolIndex.add(`${o.tenantId}:${sc.guards.patrol.assignmentId}`, base);
    let worker = new SimWorker(1, app.db, platform, sent, () => minute);
    for (minute = 0; minute <= minutes; minute++) {
      simNow = new Date(base.getTime() + minute * MIN + 1000);
      if (minute === 3) {
        await withTenant(app.db, o.tenantId, (tx) =>
          raiseSos(
            tx,
            o.tenantId,
            {
              guardId: sc.guards.sos.guardId,
              siteId: null,
              assignmentId: sc.guards.sos.assignmentId,
              eventId: newId(),
            },
            simNow,
          ),
        );
        // The guard's site, as the API would fill in.
        await platform.query(
          `update alerts set site_id = (select site_id from shifts s join shift_assignments a
             on a.shift_id = s.id where a.id = $1) where assignment_id = $1 and kind = 'sos'`,
          [sc.guards.sos.assignmentId],
        );
        log("minute 3: SOS pressed");
      }
      if (minute === 14) {
        await platform.query(
          `update alerts set status = 'acknowledged', acknowledged_at = $2, acknowledged_by = $3,
             next_step_at = null where assignment_id = $1 and kind = 'sos'`,
          [sc.guards.sos.assignmentId, simNow, sc.supervisorId],
        );
        log("minute 14: supervisor acknowledged the SOS");
      }
      if (minute === 40) {
        await platform.query(`update shift_assignments set status = 'on_duty' where id = $1`, [
          sc.guards.late.assignmentId,
        ]);
        log("minute 40: the late guard clocked in");
      }
      if (minute === crashAt) worker.dropping = true;
      if (minute === restartAt) {
        worker = new SimWorker(2, app.db, platform, sent, () => minute);
        log(`minute ${restartAt}: worker restarted`);
      }
      // The patrol detector (its own worker job), then the alert scheduler — like the real worker.
      const pr = await processDuePatrols(app.db, patrolIndex, simNow);
      if (pr.alerts.length) log(`minute ${minute}: missed patrol detected`);
      const w = worker;
      const before = sent.length;
      await runSchedulerTick(app.db, plat.db, ALL, simNow, (t, out) => w.deliver(t, out), {
        onError: (_t, err) => errors.push(`minute ${minute}: ${err.message}`),
      });
      ticks++;
      if (w.dropping && minute === crashAt) {
        dropped++;
        log(`minute ${minute}: worker died after saving, before sending`);
      }
      if (sent.length > before) log(`minute ${minute}: ${sent.length - before} message(s) sent`);
    }
    return { scenario: sc, sent, dropped, ticks, errors };
  } finally {
    await platform.end();
    await app.pool.end();
    await plat.pool.end();
  }
}

/**
 * What must be true after the run. Returns the problems found (empty = all good). Only the scenario's
 * own alerts are judged (the demo company's other shifts raise alerts too).
 */
export function checkLadders(r: LadderReport): string[] {
  const p: string[] = [...r.errors];
  const sc = r.scenario;
  const of = (who: keyof LadderScenario["guards"], kind: string) =>
    r.sent.filter((m) => m.assignmentId === sc.guards[who].assignmentId && m.kind === kind);
  // 1. Nobody is told the same step twice (on the same channel).
  const seen = new Map<string, number>();
  for (const m of r.sent.filter((x) => x.alertId))
    seen.set(
      `${m.alertId}|${m.step}|${m.userId}|${m.channel}`,
      (seen.get(`${m.alertId}|${m.step}|${m.userId}|${m.channel}`) ?? 0) + 1,
    );
  for (const [k, n] of seen) if (n !== 1) p.push(`told ${n} times: ${k}`);

  const people = (ms: SentMessage[], step: number) =>
    [...new Set(ms.filter((m) => m.step === step).map((m) => m.userId))].sort();
  const expectStep = (label: string, ms: SentMessage[], step: number, want: string[]) => {
    const got = people(ms, step);
    const w = [...want].sort();
    if (JSON.stringify(got) !== JSON.stringify(w))
      p.push(
        `${label} step ${step}: told ${got.length} (${got.join(",")}), expected ${w.join(",")}`,
      );
  };
  const up = [sc.opsId, ...sc.ownerIds];
  // 2. Late: guard, then supervisor, then ops manager + owners — for both late guards.
  for (const who of ["late", "absent"] as const) {
    const ms = of(who, "late");
    expectStep(`${who} guard late`, ms, 0, [sc.guards[who].guardId]);
    expectStep(`${who} guard late`, ms, 1, [sc.supervisorId]);
    expectStep(`${who} guard late`, ms, 2, up);
    if (ms.some((m) => (m.step ?? 0) > 2)) p.push(`${who} guard late: more than 3 steps`);
  }
  if (of("late", "late").some((m) => m.minute >= 40)) p.push("late guard: told after clocking in");
  if (of("late", "absent").length) p.push("late guard: marked absent after clocking in");
  // 3. Absent: supervisor + ops manager, once.
  expectStep("absent", of("absent", "absent"), 0, [sc.supervisorId, sc.opsId]);
  // 4. Missed patrol: supervisor, then +30 the ops manager.
  const pm = of("patrol", "patrol_missed");
  expectStep("missed patrol", pm, 0, [sc.supervisorId]);
  expectStep("missed patrol", pm, 1, [sc.opsId]);
  // 5. SOS: at once to supervisor + ops, repeated every 5 min until acknowledged at minute 14.
  const sos = of("sos", "sos");
  const steps = [...new Set(sos.map((m) => m.step))];
  if (steps.length !== 3) p.push(`SOS: ${steps.length} rounds, expected 3 (first + 2 repeats)`);
  for (const s of steps) expectStep("SOS", sos, s ?? -1, [sc.supervisorId, sc.opsId]);
  if (sos.some((m) => m.minute >= 14)) p.push("SOS: repeated after it was acknowledged");
  if (!sos.some((m) => m.minute === 3)) p.push("SOS: not sent in the minute it was pressed");
  // 6. The crash: what the dead worker saved was sent once by the new one.
  if (r.dropped !== 1) p.push(`expected one crashed tick, got ${r.dropped}`);
  if (!r.sent.some((m) => m.worker === 2 && m.minute === 17 && m.alertId))
    p.push("messages left by the crashed worker were not sent after the restart");
  return p;
}
