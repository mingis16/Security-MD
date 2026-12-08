/**
 * Pay on the server (spec §11.4, DECISIONS D-089, D-090). One function — `computeGuardMonths` —
 * loads a guard's month from the database and runs the shared `payroll.calculatePay`. Both the
 * running totals (worker, from the `pay_dirty` outbox) and the period close (API) use it, so the two
 * always agree for the same data.
 *
 * - Anything that changes pay marks `pay_dirty` (database triggers, migration 0008).
 * - The worker drains it: open months → `pay_running_totals`; locked months → an automatic
 *   correction adjustment in the next open month (a locked month never changes).
 * - Closing a month recomputes everyone, shows the reconciliation against the running totals, then
 *   writes payslips and payroll lines (append-only) and locks the month.
 */
import { PayRules, payroll, TenantSettings } from "@guardops/shared";
import { sql } from "drizzle-orm";
import { anyUuid, type Db, newId, type Tx, withTenant } from "../client";
import { platformAuditLogs, type StoredPayLine } from "../schema";

type PayInputs = payroll.PayInputs;
type PayResult = payroll.PayResult;
type PayRulesInput = payroll.PayRulesInput;
type PayShift = payroll.PayShift;
type WaivableRule = payroll.WaivableRule;

export interface PayContext {
  tenantId: string;
  timezone: string;
  currency: string;
  rules: PayRulesInput;
}

export interface YearMonth {
  year: number;
  month: number;
}

const pad = (n: number) => String(n).padStart(2, "0");
export const periodKey = (p: YearMonth) => `${p.year}-${pad(p.month)}`;
export function parsePeriodKey(key: string): YearMonth | null {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(key);
  return m ? { year: Number(m[1]), month: Number(m[2]) } : null;
}
export function nextMonth(p: YearMonth): YearMonth {
  return p.month === 12 ? { year: p.year + 1, month: 1 } : { year: p.year, month: p.month + 1 };
}
export function prevMonth(p: YearMonth): YearMonth {
  return p.month === 1 ? { year: p.year - 1, month: 12 } : { year: p.year, month: p.month - 1 };
}
const monthIndex = (p: YearMonth) => p.year * 12 + (p.month - 1);
const lastDay = (p: YearMonth) => payroll.daysInMonth(p.year, p.month);
const firstDate = (p: YearMonth) => `${periodKey(p)}-01`;
const lastDate = (p: YearMonth) => `${periodKey(p)}-${pad(lastDay(p))}`;

/** Today's date and month in the company's time zone. */
export function localToday(now: Date, timezone: string): { date: string } & YearMonth {
  const date = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  return { date, year: Number(date.slice(0, 4)), month: Number(date.slice(5, 7)) };
}

export async function loadPayContext(tx: Tx, tenantId: string): Promise<PayContext> {
  const r = await tx.execute<{ timezone: string; currency: string; settings: unknown }>(
    sql`SELECT timezone, currency, settings FROM tenants WHERE id = ${tenantId}::uuid`,
  );
  const t = r.rows[0];
  if (!t) throw new Error("loadPayContext: no such company");
  return {
    tenantId,
    timezone: t.timezone,
    currency: t.currency,
    rules: TenantSettings.parse(t.settings ?? {}).pay,
  };
}

// ── loading a month ───────────────────────────────────────────────────────────────────────────────

type AsgRow = {
  id: string;
  guard_id: string;
  status: string;
  local_date: string;
  minutes: number;
  ended: boolean;
  is_overtime: boolean;
  late_minutes: number | null;
  early_leave_minutes: number | null;
  missed: number | null;
};

/**
 * How a booked shift counts for pay (D-089):
 * completed → worked · on duty / late → worked once its end has passed · no-show → absent ·
 * on leave → paid / unpaid leave (from the leave entry; paid if none) · scheduled, confirmed →
 * not final yet · replaced, cancelled → not counted.
 */
function shiftStatus(r: AsgRow, leavePaid: boolean | undefined): PayShift["status"] | null {
  switch (r.status) {
    case "completed":
      return "worked";
    case "on_duty":
    case "late":
      // "late" = clocked in late (demo data and older rows): worked once the shift is over.
      return r.ended ? "worked" : "pending";
    case "no_show":
      return "absent";
    case "on_leave":
      return leavePaid === false ? "leave_unpaid" : "leave_paid";
    case "replaced":
    case "cancelled":
      return null;
    default:
      return "pending";
  }
}

/** Everyone `calculatePay` needs for these guards and this month, read in a handful of queries. */
export async function loadPayInputs(
  tx: Tx,
  ctx: PayContext,
  userIds: readonly string[],
  p: YearMonth,
  now: Date,
): Promise<Map<string, PayInputs>> {
  const out = new Map<string, PayInputs>();
  if (!userIds.length) return out;
  const ids = anyUuid(userIds);
  const n = nextMonth(p);
  const tz = ctx.timezone;
  const startAt = sql`make_timestamptz(${p.year}::int, ${p.month}::int, 1, 0, 0, 0, ${tz}::text)`;
  const endAt = sql`make_timestamptz(${n.year}::int, ${n.month}::int, 1, 0, 0, 0, ${tz}::text)`;

  const [users, asgs, comp, holidays, adjustments] = await Promise.all([
    tx.execute<{ id: string; employment_start: string | null; employment_end: string | null }>(sql`
      SELECT id, employment_start::text, employment_end::text FROM users WHERE id = ${ids}`),
    tx.execute<AsgRow>(sql`
      SELECT a.id, a.guard_id, a.status, a.is_overtime, a.late_minutes, a.early_leave_minutes,
             to_char(a.start_at AT TIME ZONE ${tz}::text, 'YYYY-MM-DD') AS local_date,
             (extract(epoch FROM a.end_at - a.start_at) / 60)::int AS minutes,
             a.end_at <= ${now} AS ended,
             ps.missed_count AS missed
        FROM shift_assignments a
        LEFT JOIN patrol_status ps ON ps.assignment_id = a.id
       WHERE a.guard_id = ${ids} AND a.start_at >= ${startAt} AND a.start_at < ${endAt}
       ORDER BY a.start_at, a.id`),
    tx.execute<{
      user_id: string;
      effective_from: string;
      amount_minor: string;
      allowances: { kind: string; label?: string; amountMinor: string }[];
    }>(sql`
      SELECT DISTINCT ON (user_id, effective_from)
             user_id, effective_from::text, amount_minor::text, allowances
        FROM staff_compensation
       WHERE user_id = ${ids} AND effective_from <= ${lastDate(p)}::date
       ORDER BY user_id, effective_from, created_at DESC, id DESC`),
    tx.execute<{ date: string }>(sql`
      SELECT date::text FROM public_holidays
       WHERE date BETWEEN ${firstDate(p)}::date AND ${lastDate(p)}::date ORDER BY date`),
    tx.execute<{
      id: string;
      user_id: string;
      kind: payroll.AdjustmentKind;
      direction: "add" | "deduct";
      total_minor: string;
      instalments: number;
      start_period: string;
      description: string;
    }>(sql`
      SELECT id, user_id, kind, direction, total_minor::text, instalments, start_period, description
        FROM pay_adjustments
       WHERE user_id = ${ids} AND cancelled_at IS NULL
         AND start_period <= ${periodKey(p)} AND start_period >= ${periodKey({ year: p.year - 2, month: p.month })}
       ORDER BY created_at, id`),
  ]);

  const asgIds = asgs.rows.map((a) => a.id);
  const onLeave = asgs.rows.filter((a) => a.status === "on_leave");
  const [waivers, leave] = await Promise.all([
    asgIds.length
      ? tx.execute<{ assignment_id: string; rule: WaivableRule; reason: string }>(sql`
          SELECT assignment_id, rule, reason FROM pay_waivers
           WHERE assignment_id = ${anyUuid(asgIds)} AND revoked_at IS NULL`)
      : { rows: [] },
    onLeave.length
      ? tx.execute<{ user_id: string; start_date: string; end_date: string; paid: boolean }>(sql`
          SELECT user_id, start_date::text, end_date::text, paid FROM leave_entries
           WHERE user_id = ${ids} AND cancelled_at IS NULL
             AND start_date <= ${lastDate(p)}::date AND end_date >= ${firstDate(p)}::date
           ORDER BY created_at DESC`)
      : { rows: [] },
  ]);

  const waived = new Map<string, Partial<Record<WaivableRule, string>>>();
  for (const w of waivers.rows) {
    const m = waived.get(w.assignment_id) ?? {};
    m[w.rule] = w.reason;
    waived.set(w.assignment_id, m);
  }
  const holidayList = holidays.rows.map((h) => h.date);

  for (const u of users.rows) {
    out.set(u.id, {
      period: { year: p.year, month: p.month },
      currency: ctx.currency,
      salaries: [],
      employment: { start: u.employment_start, end: u.employment_end },
      shifts: [],
      holidays: holidayList,
      adjustments: [],
    });
  }
  for (const c of comp.rows) {
    out.get(c.user_id)?.salaries.push({
      effectiveFrom: c.effective_from,
      monthlySalaryMinor: BigInt(c.amount_minor),
      allowances: (c.allowances ?? []).map((a) => ({
        kind: a.kind,
        label: a.label ?? null,
        amountMinor: BigInt(a.amountMinor),
      })),
    });
  }
  // Leave by guard (the query's order kept): one lookup per guard instead of scanning every leave
  // row for every shift — 150,000 shifts × the month's leave was most of a 5,000-guard preview (D-117).
  const leaveBy = new Map<string, typeof leave.rows>();
  for (const l of leave.rows) {
    const list = leaveBy.get(l.user_id) ?? [];
    list.push(l);
    leaveBy.set(l.user_id, list);
  }
  for (const a of asgs.rows) {
    const entry = leaveBy
      .get(a.guard_id)
      ?.find((l) => l.start_date <= a.local_date && l.end_date >= a.local_date);
    const status = shiftStatus(a, entry?.paid);
    if (!status) continue;
    out.get(a.guard_id)?.shifts.push({
      assignmentId: a.id,
      date: a.local_date,
      minutes: Math.max(0, a.minutes),
      status,
      extra: a.is_overtime,
      lateMinutes: a.late_minutes ?? 0,
      earlyLeaveMinutes: a.early_leave_minutes ?? 0,
      missedPatrols: a.missed ?? 0,
      waived: waived.get(a.id),
    });
  }
  for (const j of adjustments.rows) {
    out.get(j.user_id)?.adjustments.push({
      id: j.id,
      kind: j.kind,
      direction: j.direction,
      totalMinor: BigInt(j.total_minor),
      instalments: j.instalments,
      startPeriod: j.start_period,
      description: j.description,
    });
  }
  return out;
}

/** Load and work out these guards' month. The single code path for running totals and the close. */
export async function computeGuardMonths(
  tx: Tx,
  ctx: PayContext,
  userIds: readonly string[],
  p: YearMonth,
  now: Date,
  rulesFor?: (userId: string) => PayRulesInput,
): Promise<Map<string, PayResult>> {
  const inputs = await loadPayInputs(tx, ctx, userIds, p, now);
  const out = new Map<string, PayResult>();
  for (const [userId, inp] of inputs)
    out.set(userId, payroll.calculatePay(inp, rulesFor?.(userId) ?? ctx.rules));
  return out;
}

export function storedLines(lines: payroll.PayLine[]): StoredPayLine[] {
  return lines.map((l) => ({
    code: l.code,
    amountMinor: l.amountMinor.toString(),
    date: l.date,
    assignmentId: l.assignmentId,
    adjustmentId: l.adjustmentId,
    quantity: l.quantity,
    detail: l.detail,
    waived: l.waived
      ? { reason: l.waived.reason, originalMinor: l.waived.originalMinor.toString() }
      : null,
  }));
}

/** Upsert one guard-month into `pay_running_totals`. */
export async function writeRunningTotal(
  tx: Tx,
  ctx: PayContext,
  userId: string,
  p: YearMonth,
  r: PayResult,
): Promise<void> {
  const z = 0n;
  const ok = r.ok;
  const last = ok ? r.dailyWages.at(-1) : undefined;
  const v = {
    base: ok ? r.baseMinor : z,
    added: ok ? r.addedMinor : z,
    takenOff: ok ? r.takenOffMinor : z,
    gross: ok ? r.grossMinor : z,
    net: ok ? r.netMinor : z,
    dw: last?.dailyWageMinor ?? z,
    salary: last?.monthlySalaryMinor ?? z,
  };
  const s = ok ? r.summary : null;
  const lines = JSON.stringify(ok ? storedLines(r.lines) : []);
  await tx.execute(sql`
    INSERT INTO pay_running_totals (
      tenant_id, user_id, year, month, currency, ok, problem,
      base_minor, added_minor, taken_off_minor, gross_minor, net_minor, daily_wage_minor, salary_minor,
      days_worked, absent_days, leave_days, late_minutes, early_leave_minutes, missed_patrols,
      extra_shifts, pending_shifts, capped, warn, estimate, lines, updated_at)
    VALUES (
      ${ctx.tenantId}::uuid, ${userId}::uuid, ${p.year}, ${p.month}, ${ctx.currency}, ${ok},
      ${ok ? null : r.reason},
      ${v.base.toString()}::bigint, ${v.added.toString()}::bigint, ${v.takenOff.toString()}::bigint,
      ${v.gross.toString()}::bigint, ${v.net.toString()}::bigint, ${v.dw.toString()}::bigint,
      ${v.salary.toString()}::bigint,
      ${s?.daysWorked ?? 0}, ${s?.absentDays ?? 0}, ${s?.leaveDays ?? 0}, ${s?.lateMinutes ?? 0},
      ${s?.earlyLeaveMinutes ?? 0}, ${s?.missedPatrols ?? 0}, ${s?.extraShifts ?? 0},
      ${s?.pendingShifts ?? 0}, ${ok && r.capped}, ${ok && r.warn}, ${ok ? r.estimate : true},
      ${lines}::jsonb, now())
    ON CONFLICT (tenant_id, user_id, year, month) DO UPDATE SET
      currency = EXCLUDED.currency, ok = EXCLUDED.ok, problem = EXCLUDED.problem,
      base_minor = EXCLUDED.base_minor, added_minor = EXCLUDED.added_minor,
      taken_off_minor = EXCLUDED.taken_off_minor, gross_minor = EXCLUDED.gross_minor,
      net_minor = EXCLUDED.net_minor, daily_wage_minor = EXCLUDED.daily_wage_minor,
      salary_minor = EXCLUDED.salary_minor, days_worked = EXCLUDED.days_worked,
      absent_days = EXCLUDED.absent_days, leave_days = EXCLUDED.leave_days,
      late_minutes = EXCLUDED.late_minutes, early_leave_minutes = EXCLUDED.early_leave_minutes,
      missed_patrols = EXCLUDED.missed_patrols, extra_shifts = EXCLUDED.extra_shifts,
      pending_shifts = EXCLUDED.pending_shifts, capped = EXCLUDED.capped, warn = EXCLUDED.warn,
      estimate = EXCLUDED.estimate, lines = EXCLUDED.lines, updated_at = now()`);
}

// ── locked months: corrections in the next open month (D-090) ─────────────────────────────────────

export async function lockedPeriods(tx: Tx): Promise<Set<string>> {
  const r = await tx.execute<{ year: number; month: number }>(
    sql`SELECT year, month FROM pay_periods WHERE status = 'locked'`,
  );
  return new Set(r.rows.map((x) => periodKey(x)));
}

/** The first month after `p` that is not locked. */
export function firstOpenAfter(p: YearMonth, locked: Set<string>): YearMonth {
  let m = nextMonth(p);
  for (let i = 0; i < 240 && locked.has(periodKey(m)); i++) m = nextMonth(m);
  return m;
}

export interface CorrectionChange {
  userId: string;
  sourcePeriod: string;
  targetPeriod: string;
  /** Signed: what the guard is still owed (+) or was overpaid (−) after this change. */
  amountMinor: bigint;
  action: "created" | "updated" | "cancelled" | "none";
}

/**
 * A locked month was worked out again: compare with what the payslip paid (and any corrections
 * already made in later months) and keep one correction adjustment in the first open month.
 */
export async function correctLockedMonth(
  tx: Tx,
  ctx: PayContext,
  userId: string,
  p: YearMonth,
  locked: Set<string>,
  now: Date,
): Promise<CorrectionChange> {
  const source = periodKey(p);
  const slip = await tx.execute<{ net_minor: string; rules: unknown }>(sql`
    SELECT s.net_minor::text, s.rules FROM payslips s
      JOIN pay_periods pp ON pp.id = s.period_id
     WHERE pp.year = ${p.year} AND pp.month = ${p.month} AND s.user_id = ${userId}::uuid`);
  const paid = slip.rows[0] ? BigInt(slip.rows[0].net_minor) : 0n;
  const rules = slip.rows[0] ? PayRules.parse(slip.rows[0].rules) : ctx.rules;
  const r = (await computeGuardMonths(tx, ctx, [userId], p, now, () => rules)).get(userId);
  const fresh = r?.ok ? r.netMinor : 0n;

  const target = periodKey(firstOpenAfter(p, locked));
  const existing = await tx.execute<{
    id: string;
    direction: "add" | "deduct";
    total_minor: string;
    start_period: string;
  }>(sql`
    SELECT id, direction, total_minor::text, start_period FROM pay_adjustments
     WHERE user_id = ${userId}::uuid AND kind = 'correction' AND source_period = ${source}
       AND cancelled_at IS NULL`);
  const signed = (x: { direction: string; total_minor: string }) =>
    x.direction === "add" ? BigInt(x.total_minor) : -BigInt(x.total_minor);
  const elsewhere = existing.rows
    .filter((x) => x.start_period !== target)
    .reduce((a, x) => a + signed(x), 0n);
  const diff = fresh - paid - elsewhere;
  const cur = existing.rows.find((x) => x.start_period === target);
  const base = { userId, sourcePeriod: source, targetPeriod: target, amountMinor: diff };

  if (diff === 0n) {
    if (!cur) return { ...base, action: "none" };
    await tx.execute(sql`
      UPDATE pay_adjustments SET cancelled_at = ${now}, cancel_reason = 'No longer needed'
       WHERE id = ${cur.id}::uuid`);
    return { ...base, action: "cancelled" };
  }
  const direction = diff > 0n ? "add" : "deduct";
  const total = (diff > 0n ? diff : -diff).toString();
  if (cur) {
    if (signed(cur) === diff) return { ...base, action: "none" };
    await tx.execute(sql`
      UPDATE pay_adjustments SET direction = ${direction}, total_minor = ${total}::bigint
       WHERE id = ${cur.id}::uuid`);
    return { ...base, action: "updated" };
  }
  await tx.execute(sql`
    INSERT INTO pay_adjustments (id, tenant_id, user_id, kind, direction, total_minor, currency,
                                 instalments, start_period, description, source_period)
    VALUES (${newId()}::uuid, ${ctx.tenantId}::uuid, ${userId}::uuid, 'correction', ${direction},
            ${total}::bigint, ${ctx.currency}, 1, ${target}, ${`Correction for ${source}`}, ${source})`);
  return { ...base, action: "created" };
}

// ── the outbox ────────────────────────────────────────────────────────────────────────────────────

export interface DrainResult {
  months: number;
  updated: number;
  corrections: number;
}

/**
 * Work out the guard-months waiting in `pay_dirty` (one company, inside `withTenant`). Rows marked
 * again while we worked keep their newer `queued_at` and stay for the next round.
 */
export async function drainPayDirty(
  tx: Tx,
  tenantId: string,
  now: Date,
  limit = 500,
): Promise<DrainResult> {
  const rows = await tx.execute<{
    user_id: string;
    year: number;
    month: number;
    queued_at: string;
  }>(sql`
    SELECT user_id, year, month, queued_at::text FROM pay_dirty
     ORDER BY queued_at LIMIT ${limit}`);
  const res: DrainResult = { months: 0, updated: 0, corrections: 0 };
  if (!rows.rows.length) return res;
  const ctx = await loadPayContext(tx, tenantId);
  const locked = await lockedPeriods(tx);
  const byMonth = new Map<string, { p: YearMonth; users: string[] }>();
  for (const r of rows.rows) {
    const k = periodKey(r);
    const g = byMonth.get(k) ?? { p: { year: r.year, month: r.month }, users: [] };
    g.users.push(r.user_id);
    byMonth.set(k, g);
  }
  for (const [k, g] of byMonth) {
    res.months++;
    if (locked.has(k)) {
      for (const u of g.users) {
        const c = await correctLockedMonth(tx, ctx, u, g.p, locked, now);
        if (c.action !== "none") res.corrections++;
      }
      continue;
    }
    const results = await computeGuardMonths(tx, ctx, g.users, g.p, now);
    for (const [u, r] of results) {
      await writeRunningTotal(tx, ctx, u, g.p, r);
      res.updated++;
    }
  }
  for (const r of rows.rows) {
    await tx.execute(sql`
      DELETE FROM pay_dirty
       WHERE user_id = ${r.user_id}::uuid AND year = ${r.year} AND month = ${r.month}
         AND queued_at = ${r.queued_at}::timestamptz`);
  }
  return res;
}

/** Companies with guard-months waiting (a cross-company read; audited once a day). */
export async function tenantsWithPayWork(platformDb: Db): Promise<string[]> {
  const r = await platformDb.execute<{ tenant_id: string }>(
    sql`SELECT DISTINCT tenant_id FROM pay_dirty`,
  );
  return r.rows.map((x) => x.tenant_id);
}

export interface PayTickTotals {
  tenants: number;
  updated: number;
  corrections: number;
  errors: number;
}

/** The worker's pay tick: drain every company's outbox (spec §11.4). */
export async function runPayTick(
  appDb: Db,
  platformDb: Db,
  now: Date,
  opts: {
    audit?: (day: string) => Promise<boolean>;
    onError?: (tenantId: string, err: Error) => void;
  } = {},
): Promise<PayTickTotals> {
  const ids = await tenantsWithPayWork(platformDb);
  const day = now.toISOString().slice(0, 10);
  if (opts.audit && (await opts.audit(day))) {
    await platformDb.insert(platformAuditLogs).values({
      id: newId(),
      actorType: "system",
      actorId: null,
      actorName: "worker",
      action: "pay.running_totals_day",
      data: { day, tenantsWithWork: ids.length, note: "reads company ids with pay to work out" },
    });
  }
  const totals: PayTickTotals = { tenants: ids.length, updated: 0, corrections: 0, errors: 0 };
  for (const tenantId of ids) {
    try {
      const r = await withTenant(appDb, tenantId, (tx) => drainPayDirty(tx, tenantId, now));
      totals.updated += r.updated;
      totals.corrections += r.corrections;
    } catch (err) {
      totals.errors++;
      opts.onError?.(tenantId, err as Error);
    }
  }
  return totals;
}

// ── the month: who is paid, preview, close ────────────────────────────────────────────────────────

/**
 * Who has pay this month: staff with a salary by the month's end who were employed during it, and
 * anyone with booked shifts in it.
 */
export async function payPopulation(tx: Tx, ctx: PayContext, p: YearMonth): Promise<string[]> {
  const n = nextMonth(p);
  const tz = ctx.timezone;
  const r = await tx.execute<{ id: string }>(sql`
    SELECT u.id FROM users u
     WHERE u.role <> 'CLIENT_VIEWER'
       AND (u.employment_start IS NULL OR u.employment_start <= ${lastDate(p)}::date)
       AND (u.employment_end IS NULL OR u.employment_end >= ${firstDate(p)}::date)
       AND EXISTS (SELECT 1 FROM staff_compensation c
                    WHERE c.user_id = u.id AND c.effective_from <= ${lastDate(p)}::date)
    UNION
    SELECT DISTINCT a.guard_id FROM shift_assignments a
     WHERE a.start_at >= make_timestamptz(${p.year}::int, ${p.month}::int, 1, 0, 0, 0, ${tz}::text)
       AND a.start_at < make_timestamptz(${n.year}::int, ${n.month}::int, 1, 0, 0, 0, ${tz}::text)
       AND a.status NOT IN ('replaced', 'cancelled')
    ORDER BY 1`);
  return r.rows.map((x) => x.id);
}

export interface PeriodTotals {
  staff: number;
  paid: number;
  problems: number;
  baseMinor: string;
  addedMinor: string;
  takenOffMinor: string;
  grossMinor: string;
  netMinor: string;
  pendingShifts: number;
  capped: number;
  warn: number;
}

export interface Reconciliation {
  /** Guard-months whose running total equals the full recompute. */
  matched: number;
  mismatched: { userId: string; runningNetMinor: string; recomputedNetMinor: string }[];
  /** Guards with pay but no running total yet. */
  missing: string[];
  /** Guard-months still waiting in the outbox. */
  queued: number;
}

export interface PeriodPreview {
  period: string;
  status: "open" | "locked";
  /** The earliest the month can be closed (payday, company time). */
  closableFrom: string;
  closable: boolean;
  totals: PeriodTotals;
  reconciliation: Reconciliation;
  results: Map<string, PayResult>;
}

/** Payday this month (29–31 mean the last day in shorter months). */
export function paydayDate(p: YearMonth, rules: PayRulesInput): string {
  return `${periodKey(p)}-${pad(Math.min(rules.paydayOfMonth, lastDay(p)))}`;
}

function totalsOf(results: Map<string, PayResult>): PeriodTotals {
  let base = 0n;
  let added = 0n;
  let off = 0n;
  let gross = 0n;
  let net = 0n;
  const t = { staff: results.size, paid: 0, problems: 0, pendingShifts: 0, capped: 0, warn: 0 };
  for (const r of results.values()) {
    if (!r.ok) {
      t.problems++;
      continue;
    }
    t.paid++;
    base += r.baseMinor;
    added += r.addedMinor;
    off += r.takenOffMinor;
    gross += r.grossMinor;
    net += r.netMinor;
    t.pendingShifts += r.summary.pendingShifts;
    if (r.capped) t.capped++;
    if (r.warn) t.warn++;
  }
  return {
    ...t,
    baseMinor: base.toString(),
    addedMinor: added.toString(),
    takenOffMinor: off.toString(),
    grossMinor: gross.toString(),
    netMinor: net.toString(),
  };
}

export async function reconcile(
  tx: Tx,
  p: YearMonth,
  results: Map<string, PayResult>,
): Promise<Reconciliation> {
  const running = await tx.execute<{ user_id: string; ok: boolean; net_minor: string }>(sql`
    SELECT user_id, ok, net_minor::text FROM pay_running_totals
     WHERE year = ${p.year} AND month = ${p.month}`);
  const queued = await tx.execute<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM pay_dirty WHERE year = ${p.year} AND month = ${p.month}`);
  const byUser = new Map(running.rows.map((r) => [r.user_id, r]));
  const out: Reconciliation = {
    matched: 0,
    mismatched: [],
    missing: [],
    queued: queued.rows[0]?.n ?? 0,
  };
  for (const [userId, r] of results) {
    const row = byUser.get(userId);
    if (!row) {
      out.missing.push(userId);
      continue;
    }
    const fresh = r.ok ? r.netMinor : 0n;
    if (row.ok === r.ok && BigInt(row.net_minor) === fresh) out.matched++;
    else
      out.mismatched.push({
        userId,
        runningNetMinor: row.net_minor,
        recomputedNetMinor: fresh.toString(),
      });
  }
  return out;
}

export async function previewPeriod(
  tx: Tx,
  ctx: PayContext,
  p: YearMonth,
  now: Date,
): Promise<PeriodPreview> {
  const st = await tx.execute<{ status: "open" | "locked" }>(sql`
    SELECT status FROM pay_periods WHERE year = ${p.year} AND month = ${p.month}`);
  const users = await payPopulation(tx, ctx, p);
  const results = await computeGuardMonths(tx, ctx, users, p, now);
  const closableFrom = paydayDate(p, ctx.rules);
  return {
    period: periodKey(p),
    status: st.rows[0]?.status ?? "open",
    closableFrom,
    closable: localToday(now, ctx.timezone).date >= closableFrom,
    totals: totalsOf(results),
    reconciliation: await reconcile(tx, p, results),
    results,
  };
}

export class PayPeriodProblem extends Error {
  constructor(
    readonly code: "already_locked" | "too_early",
    message: string,
  ) {
    super(message);
  }
}

export interface LockResult {
  periodId: string;
  period: string;
  totals: PeriodTotals;
  reconciliation: Reconciliation;
  payslips: number;
}

/**
 * Close a month (D-089): recompute everyone, keep the reconciliation with the running totals,
 * write payslips + payroll lines (with the rules and daily wages as they were), and lock it. Later
 * changes to this month become corrections in the next open month.
 */
export async function lockPeriod(
  tx: Tx,
  ctx: PayContext,
  p: YearMonth,
  actorId: string | null,
  now: Date,
): Promise<LockResult> {
  // One close at a time per company and month.
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${`pay:${ctx.tenantId}:${periodKey(p)}`}))`,
  );
  const preview = await previewPeriod(tx, ctx, p, now);
  if (preview.status === "locked")
    throw new PayPeriodProblem("already_locked", "This month is already closed");
  if (!preview.closable)
    throw new PayPeriodProblem(
      "too_early",
      `This month can be closed from ${preview.closableFrom}`,
    );

  const existing = await tx.execute<{ id: string }>(
    sql`SELECT id FROM pay_periods WHERE year = ${p.year} AND month = ${p.month}`,
  );
  const periodId = existing.rows[0]?.id ?? newId();
  const totals = JSON.stringify(preview.totals);
  const recon = JSON.stringify(preview.reconciliation);
  await tx.execute(sql`
    INSERT INTO pay_periods (id, tenant_id, year, month, status, currency, totals, reconciliation,
                             locked_at, locked_by)
    VALUES (${periodId}::uuid, ${ctx.tenantId}::uuid, ${p.year}, ${p.month}, 'locked', ${ctx.currency},
            ${totals}::jsonb, ${recon}::jsonb, ${now}, ${actorId}::uuid)
    ON CONFLICT (tenant_id, year, month) DO UPDATE SET status = 'locked', totals = EXCLUDED.totals,
      reconciliation = EXCLUDED.reconciliation, locked_at = EXCLUDED.locked_at,
      locked_by = EXCLUDED.locked_by, currency = EXCLUDED.currency`);

  const ids = [...preview.results.keys()];
  const staff = ids.length
    ? await tx.execute<{
        id: string;
        full_name: string;
        badge_number: string | null;
        role: string;
        site: string | null;
        payout_method: string | null;
        payout_provider: string | null;
        payout_account: string | null;
        phone: string | null;
      }>(sql`
        SELECT u.id, u.full_name, u.badge_number, u.role, s.name AS site, u.payout_method,
               u.payout_provider, u.payout_account, u.phone
          FROM users u LEFT JOIN sites s ON s.id = u.home_site_id
         WHERE u.id = ${anyUuid(ids)}`)
    : { rows: [] };
  const staffById = new Map(staff.rows.map((s) => [s.id, s]));
  const rulesJson = JSON.stringify(ctx.rules);
  let payslips = 0;
  for (const [userId, r] of preview.results) {
    await writeRunningTotal(tx, ctx, userId, p, r);
    if (!r.ok) continue;
    const s = staffById.get(userId);
    const slipId = newId();
    const summary = JSON.stringify({ ...r.summary, capped: r.capped, warn: r.warn });
    const dailyWages = JSON.stringify(
      r.dailyWages.map((d) => ({
        ...d,
        monthlySalaryMinor: d.monthlySalaryMinor.toString(),
        dailyWageMinor: d.dailyWageMinor.toString(),
      })),
    );
    const staffJson = JSON.stringify({
      fullName: s?.full_name ?? "",
      badgeNumber: s?.badge_number ?? null,
      role: s?.role ?? null,
      site: s?.site ?? null,
      phone: s?.phone ?? null,
      payoutMethod: s?.payout_method ?? null,
      payoutProvider: s?.payout_provider ?? null,
      payoutAccount: s?.payout_account ?? null,
    });
    await tx.execute(sql`
      INSERT INTO payslips (id, tenant_id, period_id, user_id, currency, base_minor, added_minor,
                            taken_off_minor, gross_minor, net_minor, summary, daily_wages, rules, staff)
      VALUES (${slipId}::uuid, ${ctx.tenantId}::uuid, ${periodId}::uuid, ${userId}::uuid,
              ${r.currency}, ${r.baseMinor.toString()}::bigint, ${r.addedMinor.toString()}::bigint,
              ${r.takenOffMinor.toString()}::bigint, ${r.grossMinor.toString()}::bigint,
              ${r.netMinor.toString()}::bigint, ${summary}::jsonb, ${dailyWages}::jsonb,
              ${rulesJson}::jsonb, ${staffJson}::jsonb)`);
    // All of this payslip's lines in one statement.
    const values = r.lines.map((l) => {
      const waived = l.waived
        ? JSON.stringify({
            reason: l.waived.reason,
            originalMinor: l.waived.originalMinor.toString(),
          })
        : null;
      return sql`(${newId()}::uuid, ${ctx.tenantId}::uuid, ${periodId}::uuid, ${slipId}::uuid,
                ${userId}::uuid, ${l.code}, ${l.amountMinor.toString()}::bigint, ${l.quantity},
                ${l.date}::date, ${l.assignmentId}::uuid, ${l.adjustmentId}::uuid,
                ${JSON.stringify(l.detail)}::jsonb, ${waived}::jsonb)`;
    });
    if (values.length)
      await tx.execute(sql`
        INSERT INTO payroll_lines (id, tenant_id, period_id, payslip_id, user_id, code, amount_minor,
                                   quantity, line_date, assignment_id, adjustment_id, detail, waived)
        VALUES ${sql.join(values, sql`, `)}`);
    payslips++;
  }
  // The running totals now equal the recompute; nothing for this month is waiting any more.
  await tx.execute(sql`DELETE FROM pay_dirty WHERE year = ${p.year} AND month = ${p.month}`);
  return {
    periodId,
    period: periodKey(p),
    totals: preview.totals,
    reconciliation: preview.reconciliation,
    payslips,
  };
}

/** Months between two periods (for "is this month in the past"). */
export const monthsApart = (a: YearMonth, b: YearMonth) => monthIndex(b) - monthIndex(a);
