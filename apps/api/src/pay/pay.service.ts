import { Injectable } from "@nestjs/common";
import {
  anyUuid,
  computeGuardMonths,
  loadPayContext,
  localToday,
  lockPeriod,
  type PayContext,
  PayPeriodProblem,
  payPopulation,
  payslipPdf,
  parsePeriodKey,
  periodKey,
  previewPeriod,
  storedLines,
  type Tx,
  type YearMonth,
  newId,
} from "@guardops/db";
import {
  adjustmentDirection,
  type AdjustmentInput,
  type HolidayInput,
  type LeaveInput,
  parseMoney,
  type PayoutDetailsInput,
  type PayQuestionInput,
  payroll,
  TenantSettings,
  type WaiverInput,
} from "@guardops/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { AuditService } from "../audit/audit.service.js";
import type { RequestCtx, TenantPrincipal } from "../auth/principal.js";
import { AppProblem } from "../common/problem.filter.js";
import { fieldError, pgError } from "../common/validation.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import {
  buildExport,
  type Cell,
  type ExportFile,
  type ExportFormat,
  majorText,
} from "./export-file.js";

export const ListPayQuery = z.object({
  q: z.string().trim().max(100).optional(),
  siteId: z.uuid().optional(),
  show: z.enum(["all", "warn", "problem", "estimate"]).default("all"),
});
export type ListPayQuery = z.infer<typeof ListPayQuery>;

export const ListLeaveQuery = z.object({
  userId: z.uuid().optional(),
  from: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  to: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
});
export const ListAdjustmentsQuery = z.object({
  userId: z.uuid().optional(),
  period: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
    .optional(),
});

/** Bigints in rows from `tx.execute` arrive as digit strings already (pg returns int8 as text). */
type Row = Record<string, unknown>;

const PAY_ROW_COLUMNS = sql`
  rt.ok, rt.problem, rt.base_minor::text, rt.added_minor::text, rt.taken_off_minor::text,
  rt.gross_minor::text, rt.net_minor::text, rt.daily_wage_minor::text, rt.salary_minor::text,
  rt.days_worked, rt.absent_days, rt.leave_days, rt.late_minutes, rt.early_leave_minutes,
  rt.missed_patrols, rt.extra_shifts, rt.pending_shifts, rt.capped, rt.warn, rt.estimate,
  rt.updated_at`;

function camel(r: Row): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(r))
    out[k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())] = v;
  return out;
}

/** Pay (spec §11): the Pay page, leave, holidays, adjustments, waivers, closing a month, exports. */
@Injectable()
export class PayService {
  constructor(
    private readonly tenantDb: TenantDb,
    private readonly audit: AuditService,
  ) {}

  private record(
    tx: Tx,
    p: TenantPrincipal,
    ctx: RequestCtx,
    action: string,
    targetType: string,
    targetId: string,
    data: Record<string, unknown> = {},
  ) {
    return this.audit.record(tx, {
      tenantId: p.tenantId,
      actor: { type: "user", id: p.userId },
      action,
      targetType,
      targetId,
      data,
      ctx,
    });
  }

  period(key: string): YearMonth {
    const p = parsePeriodKey(key);
    if (!p) throw new AppProblem("VALIDATION_FAILED", "Use a month like 2026-12");
    return p;
  }

  private async status(tx: Tx, p: YearMonth) {
    const r = await tx.execute<{
      id: string;
      status: "open" | "locked";
      locked_at: Date | null;
    }>(sql`
      SELECT id, status, locked_at FROM pay_periods WHERE year = ${p.year} AND month = ${p.month}`);
    return r.rows[0] ?? null;
  }

  private async assertStaff(tx: Tx, userId: string) {
    const r = await tx.execute<{ id: string; full_name: string }>(sql`
      SELECT id, full_name FROM users
       WHERE id = ${userId}::uuid AND deleted_at IS NULL AND role <> 'CLIENT_VIEWER'`);
    if (!r.rows[0]) throw fieldError(["userId"], "Pick a person from the list");
    return r.rows[0];
  }

  // ── the Pay page ────────────────────────────────────────────────────────────────────────────

  list(p: TenantPrincipal, key: string, q: ListPayQuery) {
    const ym = this.period(key);
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const ctx = await loadPayContext(tx, p.tenantId);
      const st = await this.status(tx, ym);
      const locked = st?.status === "locked";
      const ids = locked ? [] : await payPopulation(tx, ctx, ym);
      const where = [sql`true`];
      if (q.q)
        where.push(sql`(u.full_name ILIKE ${`%${q.q}%`} OR u.badge_number ILIKE ${`%${q.q}%`})`);
      if (q.siteId) where.push(sql`u.home_site_id = ${q.siteId}::uuid`);
      const cond = sql.join(where, sql` AND `);
      const rows = locked
        ? await tx.execute<Row>(sql`
            SELECT u.id AS user_id, u.full_name, u.badge_number, s.name AS site, ps.id AS payslip_id,
                   true AS ok, NULL AS problem, ps.base_minor::text, ps.added_minor::text,
                   ps.taken_off_minor::text, ps.gross_minor::text, ps.net_minor::text,
                   (ps.summary->>'daysWorked')::int AS days_worked,
                   (ps.summary->>'absentDays')::int AS absent_days,
                   (ps.summary->>'leaveDays')::int AS leave_days,
                   (ps.summary->>'lateMinutes')::int AS late_minutes,
                   (ps.summary->>'missedPatrols')::int AS missed_patrols,
                   (ps.summary->>'extraShifts')::int AS extra_shifts,
                   0 AS pending_shifts, coalesce((ps.summary->>'capped')::boolean, false) AS capped,
                   coalesce((ps.summary->>'warn')::boolean, false) AS warn, false AS estimate,
                   ps.created_at AS updated_at
              FROM payslips ps JOIN users u ON u.id = ps.user_id
              LEFT JOIN sites s ON s.id = u.home_site_id
             WHERE ps.period_id = ${st.id}::uuid AND ${cond}
             ORDER BY u.full_name`)
        : ids.length
          ? await tx.execute<Row>(sql`
              SELECT u.id AS user_id, u.full_name, u.badge_number, s.name AS site, NULL AS payslip_id,
                     ${PAY_ROW_COLUMNS}, rt.user_id IS NULL AS working_out
                FROM users u
                LEFT JOIN sites s ON s.id = u.home_site_id
                LEFT JOIN pay_running_totals rt
                  ON rt.user_id = u.id AND rt.year = ${ym.year} AND rt.month = ${ym.month}
               WHERE u.id = ${anyUuid(ids)} AND ${cond}
               ORDER BY u.full_name`)
          : { rows: [] as Row[] };
      let list = rows.rows.map(camel);
      if (q.show === "warn") list = list.filter((r) => r.warn || r.capped);
      if (q.show === "problem") list = list.filter((r) => r.ok === false);
      if (q.show === "estimate") list = list.filter((r) => r.estimate);
      const queued = await tx.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM pay_dirty WHERE year = ${ym.year} AND month = ${ym.month}`);
      let net = 0n;
      let gross = 0n;
      let off = 0n;
      for (const r of rows.rows) {
        net += BigInt((r.net_minor as string | null) ?? 0);
        gross += BigInt((r.gross_minor as string | null) ?? 0);
        off += BigInt((r.taken_off_minor as string | null) ?? 0);
      }
      const closableFrom = `${key}-${String(Math.min(ctx.rules.paydayOfMonth, payroll.daysInMonth(ym.year, ym.month))).padStart(2, "0")}`;
      return {
        period: key,
        status: st?.status ?? "open",
        lockedAt: st?.locked_at ?? null,
        currency: ctx.currency,
        closableFrom,
        closable: !locked && localToday(new Date(), ctx.timezone).date >= closableFrom,
        queued: queued.rows[0]?.n ?? 0,
        totals: {
          staff: rows.rows.length,
          netMinor: net.toString(),
          grossMinor: gross.toString(),
          takenOffMinor: off.toString(),
        },
        rows: list,
      };
    });
  }

  /** One guard's month: the numbers, every line, and a calendar of their shifts (the "why"). */
  guardMonth(p: TenantPrincipal, key: string, userId: string) {
    const ym = this.period(key);
    return this.tenantDb.run(p.tenantId, async (tx) =>
      this.guardMonthIn(tx, await loadPayContext(tx, p.tenantId), ym, userId),
    );
  }

  async guardMonthIn(
    tx: Tx,
    ctx: PayContext,
    ym: YearMonth,
    userId: string,
    opts: { forGuard?: boolean } = {},
  ) {
    const staff = await tx.execute<Row>(sql`
      SELECT u.id, u.full_name, u.badge_number, s.name AS site, u.payout_method, u.payout_provider,
             u.payout_account, u.employment_start::text, u.employment_end::text
        FROM users u LEFT JOIN sites s ON s.id = u.home_site_id
       WHERE u.id = ${userId}::uuid AND u.role <> 'CLIENT_VIEWER'`);
    if (!staff.rows[0]) throw new AppProblem("NOT_FOUND");
    const st = await this.status(tx, ym);
    let pay: Row;
    if (st?.status === "locked") {
      const slip = await tx.execute<Row>(sql`
        SELECT id, base_minor::text, added_minor::text, taken_off_minor::text, gross_minor::text,
               net_minor::text, summary, daily_wages, created_at
          FROM payslips WHERE period_id = ${st.id}::uuid AND user_id = ${userId}::uuid`);
      const s = slip.rows[0];
      const lines = s
        ? await tx.execute<Row>(sql`
            SELECT code, amount_minor::text, line_date::text AS date, assignment_id, adjustment_id,
                   quantity, detail, waived
              FROM payroll_lines WHERE payslip_id = ${s.id as string}::uuid ORDER BY created_at, id`)
        : { rows: [] };
      pay = s
        ? {
            ok: true,
            payslipId: s.id,
            baseMinor: s.base_minor,
            addedMinor: s.added_minor,
            takenOffMinor: s.taken_off_minor,
            grossMinor: s.gross_minor,
            netMinor: s.net_minor,
            summary: s.summary,
            dailyWages: s.daily_wages,
            estimate: false,
            lines: lines.rows.map((l) => ({
              code: l.code,
              amountMinor: l.amount_minor,
              date: l.date,
              assignmentId: l.assignment_id,
              adjustmentId: l.adjustment_id,
              quantity: l.quantity,
              detail: l.detail,
              waived: l.waived,
            })),
          }
        : { ok: false, problem: "no_payslip", lines: [] };
    } else {
      const r = (await computeGuardMonths(tx, ctx, [userId], ym, new Date())).get(userId);
      pay =
        r && r.ok
          ? {
              ok: true,
              payslipId: null,
              baseMinor: r.baseMinor.toString(),
              addedMinor: r.addedMinor.toString(),
              takenOffMinor: r.takenOffMinor.toString(),
              grossMinor: r.grossMinor.toString(),
              netMinor: r.netMinor.toString(),
              capped: r.capped,
              warn: r.warn,
              summary: r.summary,
              dailyWages: r.dailyWages.map((d) => ({
                ...d,
                monthlySalaryMinor: d.monthlySalaryMinor.toString(),
                dailyWageMinor: d.dailyWageMinor.toString(),
              })),
              estimate: r.estimate,
              lines: storedLines(r.lines),
            }
          : { ok: false, problem: r && !r.ok ? r.reason : "no_salary", lines: [] };
    }
    const n =
      ym.month === 12 ? { year: ym.year + 1, month: 1 } : { year: ym.year, month: ym.month + 1 };
    const tz = ctx.timezone;
    const shifts = await tx.execute<Row>(sql`
      SELECT a.id AS assignment_id, a.status, a.is_overtime AS extra, a.late_minutes,
             a.early_leave_minutes, a.start_at, a.end_at, si.name AS site,
             to_char(a.start_at AT TIME ZONE ${tz}::text, 'YYYY-MM-DD') AS date,
             ps.missed_count AS missed_patrols,
             coalesce((SELECT json_agg(json_build_object('id', w.id, 'rule', w.rule, 'reason', w.reason))
                         FROM pay_waivers w WHERE w.assignment_id = a.id AND w.revoked_at IS NULL), '[]') AS waivers
        FROM shift_assignments a
        JOIN shifts sh ON sh.id = a.shift_id
        JOIN sites si ON si.id = sh.site_id
        LEFT JOIN patrol_status ps ON ps.assignment_id = a.id
       WHERE a.guard_id = ${userId}::uuid
         AND a.start_at >= make_timestamptz(${ym.year}::int, ${ym.month}::int, 1, 0, 0, 0, ${tz}::text)
         AND a.start_at < make_timestamptz(${n.year}::int, ${n.month}::int, 1, 0, 0, 0, ${tz}::text)
       ORDER BY a.start_at`);
    const first = `${periodKey(ym)}-01`;
    const last = `${periodKey(ym)}-${String(payroll.daysInMonth(ym.year, ym.month)).padStart(2, "0")}`;
    const [leave, holidays, adjustments] = await Promise.all([
      tx.execute<Row>(sql`
        SELECT id, start_date::text, end_date::text, kind, paid, reason FROM leave_entries
         WHERE user_id = ${userId}::uuid AND cancelled_at IS NULL
           AND start_date <= ${last}::date AND end_date >= ${first}::date ORDER BY start_date`),
      tx.execute<Row>(sql`
        SELECT date::text, name FROM public_holidays
         WHERE date BETWEEN ${first}::date AND ${last}::date ORDER BY date`),
      opts.forGuard
        ? { rows: [] as Row[] }
        : tx.execute<Row>(sql`
            SELECT id, kind, direction, total_minor::text, instalments, start_period, description,
                   source_period, created_at
              FROM pay_adjustments
             WHERE user_id = ${userId}::uuid AND cancelled_at IS NULL
               AND start_period <= ${periodKey(ym)} ORDER BY created_at DESC LIMIT 50`),
    ]);
    const person = camel(staff.rows[0]);
    if (opts.forGuard) {
      delete person.payoutAccount;
    }
    return {
      period: periodKey(ym),
      status: st?.status ?? "open",
      currency: ctx.currency,
      staff: person,
      pay,
      shifts: shifts.rows.map(camel),
      leave: leave.rows.map(camel),
      holidays: holidays.rows.map(camel),
      adjustments: adjustments.rows.map(camel),
    };
  }

  // ── closing a month ─────────────────────────────────────────────────────────────────────────

  /**
   * Previews in progress or just finished, per company and month. Working out a 5,000-guard month
   * takes seconds of CPU; when several office people open the preview together they share one
   * calculation instead of each starting their own (found by the load test, LOAD_TEST.md, D-117).
   * Closing a month never uses this: `lockPeriod` always works it out afresh.
   */
  private readonly previews = new Map<string, { at: number; result: Promise<unknown> }>();
  static readonly PREVIEW_REUSE_MS = 5_000;

  preview(p: TenantPrincipal, key: string) {
    const ym = this.period(key);
    const cacheKey = `${p.tenantId}:${ym.year}-${ym.month}`;
    const now = Date.now();
    for (const [k, v] of this.previews)
      if (now - v.at > PayService.PREVIEW_REUSE_MS * 6) this.previews.delete(k);
    const hit = this.previews.get(cacheKey);
    if (hit && now - hit.at <= PayService.PREVIEW_REUSE_MS)
      return hit.result as ReturnType<typeof this.computePreview>;
    const result = this.computePreview(p, ym);
    this.previews.set(cacheKey, { at: now, result });
    // A failed preview is not reused.
    result.catch(() => this.previews.delete(cacheKey));
    return result;
  }

  private computePreview(p: TenantPrincipal, ym: ReturnType<PayService["period"]>) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const ctx = await loadPayContext(tx, p.tenantId);
      const pv = await previewPeriod(tx, ctx, ym, new Date());
      return { ...(await this.withNames(tx, pv)), currency: ctx.currency };
    });
  }

  private async withNames(tx: Tx, pv: Awaited<ReturnType<typeof previewPeriod>>) {
    const ids = [
      ...pv.reconciliation.mismatched.map((m) => m.userId),
      ...pv.reconciliation.missing,
      ...[...pv.results].filter(([, r]) => !r.ok).map(([id]) => id),
    ];
    const names = new Map<string, string>();
    if (ids.length) {
      const r = await tx.execute<{ id: string; full_name: string }>(sql`
        SELECT id, full_name FROM users WHERE id = ${anyUuid(ids)}`);
      for (const x of r.rows) names.set(x.id, x.full_name);
    }
    return {
      period: pv.period,
      status: pv.status,
      closableFrom: pv.closableFrom,
      closable: pv.closable,
      totals: pv.totals,
      reconciliation: {
        ...pv.reconciliation,
        mismatched: pv.reconciliation.mismatched.map((m) => ({
          ...m,
          fullName: names.get(m.userId) ?? "",
        })),
        missing: pv.reconciliation.missing.map((id) => ({
          userId: id,
          fullName: names.get(id) ?? "",
        })),
      },
      problems: [...pv.results]
        .filter(([, r]) => !r.ok)
        .map(([id, r]) => ({
          userId: id,
          fullName: names.get(id) ?? "",
          reason: r.ok ? null : r.reason,
        })),
    };
  }

  async lock(p: TenantPrincipal, key: string, reqCtx: RequestCtx) {
    const ym = this.period(key);
    try {
      return await this.lockInTx(p, ym, reqCtx);
    } finally {
      // Any preview from before the close is out of date.
      this.previews.delete(`${p.tenantId}:${ym.year}-${ym.month}`);
    }
  }

  private lockInTx(p: TenantPrincipal, ym: YearMonth, reqCtx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const ctx = await loadPayContext(tx, p.tenantId);
      try {
        const r = await lockPeriod(tx, ctx, ym, p.userId, new Date());
        await this.record(tx, p, reqCtx, "pay.period_locked", "pay_period", r.periodId, {
          period: r.period,
          totals: r.totals,
          mismatched: r.reconciliation.mismatched.length,
          missing: r.reconciliation.missing.length,
        });
        return {
          period: r.period,
          payslips: r.payslips,
          totals: r.totals,
          reconciliation: r.reconciliation,
        };
      } catch (err) {
        if (err instanceof PayPeriodProblem)
          throw new AppProblem(
            err.code === "already_locked" ? "CONFLICT" : "VALIDATION_FAILED",
            err.message,
          );
        throw err;
      }
    });
  }

  // ── leave (the office marks it, D-088) ─────────────────────────────────────────────────────

  listLeave(p: TenantPrincipal, q: z.infer<typeof ListLeaveQuery>) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const where = [sql`l.cancelled_at IS NULL`];
      if (q.userId) where.push(sql`l.user_id = ${q.userId}::uuid`);
      if (q.from) where.push(sql`l.end_date >= ${q.from}::date`);
      if (q.to) where.push(sql`l.start_date <= ${q.to}::date`);
      const r = await tx.execute<Row>(sql`
        SELECT l.id, l.user_id, u.full_name, l.start_date::text, l.end_date::text, l.kind, l.paid,
               l.reason, l.created_at
          FROM leave_entries l JOIN users u ON u.id = l.user_id
         WHERE ${sql.join(where, sql` AND `)}
         ORDER BY l.start_date DESC LIMIT 500`);
      return r.rows.map(camel);
    });
  }

  addLeave(p: TenantPrincipal, input: LeaveInput, reqCtx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      await this.assertStaff(tx, input.userId);
      const overlap = await tx.execute(sql`
        SELECT 1 FROM leave_entries WHERE user_id = ${input.userId}::uuid AND cancelled_at IS NULL
           AND start_date <= ${input.endDate}::date AND end_date >= ${input.startDate}::date`);
      if (overlap.rows.length)
        throw fieldError(["startDate"], "This person already has leave on some of these days");
      const id = newId();
      await tx.execute(sql`
        INSERT INTO leave_entries (id, tenant_id, user_id, start_date, end_date, kind, paid, reason, created_by)
        VALUES (${id}::uuid, ${p.tenantId}::uuid, ${input.userId}::uuid, ${input.startDate}::date,
                ${input.endDate}::date, ${input.kind}, ${input.paid}, ${input.reason ?? null}, ${p.userId}::uuid)`);
      // Their booked shifts on those days become "on leave" (not shifts already worked).
      const tz = sql`(SELECT timezone FROM tenants WHERE id = ${p.tenantId}::uuid)`;
      const changed = await tx.execute<{ id: string }>(sql`
        UPDATE shift_assignments SET status = 'on_leave'
         WHERE guard_id = ${input.userId}::uuid
           AND status IN ('scheduled', 'confirmed', 'no_show')
           AND (start_at AT TIME ZONE ${tz})::date BETWEEN ${input.startDate}::date AND ${input.endDate}::date
        RETURNING id`);
      await this.record(tx, p, reqCtx, "pay.leave_added", "user", input.userId, {
        leaveId: id,
        startDate: input.startDate,
        endDate: input.endDate,
        kind: input.kind,
        paid: input.paid,
        shifts: changed.rows.length,
      });
      return { id, shiftsOnLeave: changed.rows.length };
    });
  }

  cancelLeave(p: TenantPrincipal, id: string, reqCtx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const r = await tx.execute<{ user_id: string; start_date: string; end_date: string }>(sql`
        UPDATE leave_entries SET cancelled_at = now(), cancelled_by = ${p.userId}::uuid
         WHERE id = ${id}::uuid AND cancelled_at IS NULL
        RETURNING user_id, start_date::text, end_date::text`);
      const l = r.rows[0];
      if (!l) throw new AppProblem("NOT_FOUND");
      // Shifts that were on leave go back: still to come → scheduled; already passed → no-show.
      const tz = sql`(SELECT timezone FROM tenants WHERE id = ${p.tenantId}::uuid)`;
      const back = await tx.execute<{ id: string }>(sql`
        UPDATE shift_assignments a
           SET status = CASE WHEN a.start_at > now() THEN 'scheduled' ELSE 'no_show' END
         WHERE a.guard_id = ${l.user_id}::uuid AND a.status = 'on_leave'
           AND (a.start_at AT TIME ZONE ${tz})::date BETWEEN ${l.start_date}::date AND ${l.end_date}::date
           AND NOT EXISTS (
             SELECT 1 FROM leave_entries o WHERE o.user_id = a.guard_id AND o.cancelled_at IS NULL
                AND (a.start_at AT TIME ZONE ${tz})::date BETWEEN o.start_date AND o.end_date)
        RETURNING a.id`);
      await this.record(tx, p, reqCtx, "pay.leave_cancelled", "user", l.user_id, {
        leaveId: id,
        shiftsRestored: back.rows.length,
      });
      return { ok: true, shiftsRestored: back.rows.length };
    });
  }

  // ── public holidays ─────────────────────────────────────────────────────────────────────────

  listHolidays(p: TenantPrincipal, year: number) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const r = await tx.execute<Row>(sql`
        SELECT id, date::text, name FROM public_holidays
         WHERE date BETWEEN ${`${year}-01-01`}::date AND ${`${year}-12-31`}::date ORDER BY date`);
      return r.rows.map(camel);
    });
  }

  addHoliday(p: TenantPrincipal, input: HolidayInput, reqCtx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const id = newId();
      try {
        await tx.transaction((sp) =>
          sp.execute(sql`
            INSERT INTO public_holidays (id, tenant_id, date, name, created_by)
            VALUES (${id}::uuid, ${p.tenantId}::uuid, ${input.date}::date, ${input.name}, ${p.userId}::uuid)`),
        );
      } catch (err) {
        if (pgError(err).code === "23505")
          throw fieldError(["date"], "There is already a holiday on this day");
        throw err;
      }
      await this.record(tx, p, reqCtx, "pay.holiday_added", "public_holiday", id, { ...input });
      return { id, ...input };
    });
  }

  removeHoliday(p: TenantPrincipal, id: string, reqCtx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const r = await tx.execute<{ date: string; name: string }>(sql`
        DELETE FROM public_holidays WHERE id = ${id}::uuid RETURNING date::text, name`);
      if (!r.rows[0]) throw new AppProblem("NOT_FOUND");
      await this.record(tx, p, reqCtx, "pay.holiday_removed", "public_holiday", id, {
        ...r.rows[0],
      });
      return { ok: true };
    });
  }

  // ── adjustments (advances, loans, uniform, bonuses…) ───────────────────────────────────────

  listAdjustments(p: TenantPrincipal, q: z.infer<typeof ListAdjustmentsQuery>) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const where = [sql`true`];
      if (q.userId) where.push(sql`a.user_id = ${q.userId}::uuid`);
      if (q.period) {
        // Active in this month: started on or before it and instalments not finished.
        where.push(sql`a.start_period <= ${q.period}`);
        where.push(
          sql`(to_date(a.start_period, 'YYYY-MM') + make_interval(months => a.instalments)) > to_date(${q.period}, 'YYYY-MM')`,
        );
      }
      const r = await tx.execute<Row>(sql`
        SELECT a.id, a.user_id, u.full_name, a.kind, a.direction, a.total_minor::text, a.currency,
               a.instalments, a.start_period, a.description, a.source_period, a.created_at,
               a.cancelled_at, a.cancel_reason
          FROM pay_adjustments a JOIN users u ON u.id = a.user_id
         WHERE ${sql.join(where, sql` AND `)}
         ORDER BY a.created_at DESC LIMIT 500`);
      return r.rows.map(camel);
    });
  }

  addAdjustment(p: TenantPrincipal, input: AdjustmentInput, reqCtx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      await this.assertStaff(tx, input.userId);
      const ctx = await loadPayContext(tx, p.tenantId);
      const total = parseMoney(input.amount, ctx.currency);
      if (total === null || total <= 0n)
        throw fieldError(["amount"], "Type an amount like 500 or 1,250.50");
      const start = this.period(input.startPeriod);
      if ((await this.status(tx, start))?.status === "locked")
        throw fieldError(["startPeriod"], "That month is closed. Pick an open month");
      const id = newId();
      const direction = adjustmentDirection(input.kind);
      await tx.execute(sql`
        INSERT INTO pay_adjustments (id, tenant_id, user_id, kind, direction, total_minor, currency,
                                     instalments, start_period, description, created_by)
        VALUES (${id}::uuid, ${p.tenantId}::uuid, ${input.userId}::uuid, ${input.kind}, ${direction},
                ${total.toString()}::bigint, ${ctx.currency}, ${input.instalments}, ${input.startPeriod},
                ${input.description}, ${p.userId}::uuid)`);
      await this.record(tx, p, reqCtx, "pay.adjustment_added", "user", input.userId, {
        adjustmentId: id,
        kind: input.kind,
        totalMinor: total.toString(),
        instalments: input.instalments,
        startPeriod: input.startPeriod,
      });
      return { id, direction, totalMinor: total.toString() };
    });
  }

  cancelAdjustment(p: TenantPrincipal, id: string, reason: string, reqCtx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const r = await tx.execute<{ user_id: string; kind: string }>(sql`
        UPDATE pay_adjustments
           SET cancelled_at = now(), cancelled_by = ${p.userId}::uuid, cancel_reason = ${reason}
         WHERE id = ${id}::uuid AND cancelled_at IS NULL AND kind <> 'correction'
        RETURNING user_id, kind`);
      if (!r.rows[0]) throw new AppProblem("NOT_FOUND");
      await this.record(tx, p, reqCtx, "pay.adjustment_cancelled", "user", r.rows[0].user_id, {
        adjustmentId: id,
        reason,
      });
      return { ok: true };
    });
  }

  // ── waivers ────────────────────────────────────────────────────────────────────────────────

  addWaiver(p: TenantPrincipal, input: WaiverInput, reqCtx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const a = await tx.execute<{ guard_id: string }>(sql`
        SELECT guard_id FROM shift_assignments WHERE id = ${input.assignmentId}::uuid`);
      if (!a.rows[0]) throw new AppProblem("NOT_FOUND");
      const id = newId();
      try {
        await tx.transaction((sp) =>
          sp.execute(sql`
            INSERT INTO pay_waivers (id, tenant_id, assignment_id, user_id, rule, reason, created_by)
            VALUES (${id}::uuid, ${p.tenantId}::uuid, ${input.assignmentId}::uuid,
                    ${a.rows[0]!.guard_id}::uuid, ${input.rule}, ${input.reason}, ${p.userId}::uuid)`),
        );
      } catch (err) {
        if (pgError(err).code === "23505")
          throw new AppProblem("CONFLICT", "This is already waived");
        throw err;
      }
      await this.record(tx, p, reqCtx, "pay.waiver_added", "user", a.rows[0].guard_id, {
        waiverId: id,
        assignmentId: input.assignmentId,
        rule: input.rule,
        reason: input.reason,
      });
      return { id };
    });
  }

  revokeWaiver(p: TenantPrincipal, id: string, reqCtx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const r = await tx.execute<{ user_id: string }>(sql`
        UPDATE pay_waivers SET revoked_at = now(), revoked_by = ${p.userId}::uuid
         WHERE id = ${id}::uuid AND revoked_at IS NULL RETURNING user_id`);
      if (!r.rows[0]) throw new AppProblem("NOT_FOUND");
      await this.record(tx, p, reqCtx, "pay.waiver_revoked", "user", r.rows[0].user_id, {
        waiverId: id,
      });
      return { ok: true };
    });
  }

  // ── payout details ─────────────────────────────────────────────────────────────────────────

  getPayout(p: TenantPrincipal, userId: string) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const r = await tx.execute<Row>(sql`
        SELECT payout_method, payout_provider, payout_account FROM users
         WHERE id = ${userId}::uuid AND role <> 'CLIENT_VIEWER'`);
      if (!r.rows[0]) throw new AppProblem("NOT_FOUND");
      return camel(r.rows[0]);
    });
  }

  setPayout(p: TenantPrincipal, userId: string, input: PayoutDetailsInput, reqCtx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const r = await tx.execute(sql`
        UPDATE users SET payout_method = ${input.payoutMethod}, payout_provider = ${input.payoutProvider || null},
                         payout_account = ${input.payoutAccount || null}
         WHERE id = ${userId}::uuid AND role <> 'CLIENT_VIEWER' RETURNING id`);
      if (!r.rows.length) throw new AppProblem("NOT_FOUND");
      // The account number itself is not written to the audit log.
      await this.record(tx, p, reqCtx, "pay.payout_updated", "user", userId, {
        payoutMethod: input.payoutMethod,
        payoutProvider: input.payoutProvider,
        accountSet: Boolean(input.payoutAccount),
      });
      return { ok: true };
    });
  }

  // ── exports (closed months) ────────────────────────────────────────────────────────────────

  private async lockedSlips(tx: Tx, ym: YearMonth) {
    const st = await this.status(tx, ym);
    if (st?.status !== "locked")
      throw new AppProblem("CONFLICT", "Close the month first, then export it");
    const periodId = st.id;
    const r = await tx.execute<Row>(sql`
      SELECT ps.id, ps.user_id, ps.currency, ps.base_minor::text, ps.added_minor::text,
             ps.taken_off_minor::text, ps.gross_minor::text, ps.net_minor::text, ps.summary, ps.staff
        FROM payslips ps WHERE ps.period_id = ${st.id}::uuid
       ORDER BY ps.staff->>'fullName', ps.id`);
    return Object.assign(r.rows, { periodId });
  }

  exportPayroll(p: TenantPrincipal, key: string, format: ExportFormat, reqCtx: RequestCtx) {
    const ym = this.period(key);
    return this.tenantDb.run(p.tenantId, async (tx): Promise<ExportFile> => {
      const slips = await this.lockedSlips(tx, ym);
      const header = [
        "Badge",
        "Name",
        "Site",
        "Days worked",
        "Absent days",
        "Leave days",
        "Late minutes",
        "Extra shifts",
        "Missed patrols",
        "Salary",
        "Added",
        "Gross",
        "Taken off",
        "Take-home",
        "Currency",
      ];
      const rows: Cell[][] = slips.map((s) => {
        const st = s.staff as Record<string, string | null>;
        const sm = s.summary as Record<string, number>;
        const cur = s.currency as string;
        return [
          st.badgeNumber ?? "",
          st.fullName ?? "",
          st.site ?? "",
          sm.daysWorked ?? 0,
          sm.absentDays ?? 0,
          sm.leaveDays ?? 0,
          sm.lateMinutes ?? 0,
          sm.extraShifts ?? 0,
          sm.missedPatrols ?? 0,
          majorText(s.base_minor as string, cur),
          majorText(s.added_minor as string, cur),
          majorText(s.gross_minor as string, cur),
          majorText(s.taken_off_minor as string, cur),
          majorText(s.net_minor as string, cur),
          cur,
        ];
      });
      await this.record(tx, p, reqCtx, "pay.exported", "pay_period", slips.periodId, {
        kind: "payroll",
        period: key,
        format,
        rows: rows.length,
      });
      return buildExport(`payroll-${key}`, format, header, rows);
    });
  }

  exportPayout(p: TenantPrincipal, key: string, format: ExportFormat, reqCtx: RequestCtx) {
    const ym = this.period(key);
    return this.tenantDb.run(p.tenantId, async (tx): Promise<ExportFile> => {
      const slips = await this.lockedSlips(tx, ym);
      const t = await tx.execute<{ settings: unknown }>(
        sql`SELECT settings FROM tenants WHERE id = ${p.tenantId}::uuid`,
      );
      const cfg = TenantSettings.parse(t.rows[0]?.settings ?? {}).payout;
      const titles: Record<string, string> = {
        badge: "Badge",
        name: "Name",
        phone: "Phone",
        method: "Method",
        provider: "Provider",
        account: "Account",
        amount: "Amount",
        currency: "Currency",
        site: "Site",
        period: "Period",
      };
      const rows: Cell[][] = slips
        .filter((s) => BigInt(s.net_minor as string) > 0n)
        .map((s) => {
          const st = s.staff as Record<string, string | null>;
          const cur = s.currency as string;
          const v: Record<string, Cell> = {
            badge: st.badgeNumber ?? "",
            name: st.fullName ?? "",
            phone: st.phone ?? "",
            method: st.payoutMethod ?? "",
            provider: st.payoutProvider ?? "",
            account: st.payoutAccount ?? "",
            amount:
              cfg.amountAs === "minor"
                ? (s.net_minor as string)
                : majorText(s.net_minor as string, cur),
            currency: cur,
            site: st.site ?? "",
            period: key,
          };
          return cfg.columns.map((c) => v[c] ?? "");
        });
      await this.record(tx, p, reqCtx, "pay.exported", "pay_period", slips.periodId, {
        kind: "payout",
        period: key,
        format,
        rows: rows.length,
      });
      return buildExport(
        `payout-${key}`,
        format,
        cfg.columns.map((c) => titles[c] ?? c),
        rows,
      );
    });
  }

  /** A payslip as a PDF (office: any; a guard: only their own). */
  payslipFile(p: TenantPrincipal, payslipId: string, ownOnly: boolean) {
    return this.tenantDb.run(p.tenantId, async (tx): Promise<ExportFile> => {
      const r = await tx.execute<Row>(sql`
        SELECT ps.id, ps.user_id, ps.currency, ps.base_minor::text, ps.added_minor::text,
               ps.taken_off_minor::text, ps.gross_minor::text, ps.net_minor::text, ps.summary,
               ps.daily_wages, ps.staff, pp.year, pp.month, pp.locked_at, t.name AS company
          FROM payslips ps JOIN pay_periods pp ON pp.id = ps.period_id
          JOIN tenants t ON t.id = ps.tenant_id
         WHERE ps.id = ${payslipId}::uuid`);
      const s = r.rows[0];
      if (!s || (ownOnly && s.user_id !== p.userId)) throw new AppProblem("NOT_FOUND");
      const lines = await tx.execute<Row>(sql`
        SELECT code, amount_minor::text, line_date::text AS date, assignment_id, adjustment_id,
               quantity, detail, waived
          FROM payroll_lines WHERE payslip_id = ${payslipId}::uuid ORDER BY created_at, id`);
      const key = periodKey({ year: s.year as number, month: s.month as number });
      const staff = s.staff as Record<string, string | null>;
      const body = await payslipPdf({
        company: { name: s.company as string },
        period: key,
        currency: s.currency as string,
        staff: {
          fullName: staff.fullName ?? "",
          badgeNumber: staff.badgeNumber ?? null,
          site: staff.site ?? null,
          payoutMethod: staff.payoutMethod ?? null,
          payoutProvider: staff.payoutProvider ?? null,
          payoutAccount: staff.payoutAccount ?? null,
        },
        baseMinor: s.base_minor as string,
        addedMinor: s.added_minor as string,
        takenOffMinor: s.taken_off_minor as string,
        grossMinor: s.gross_minor as string,
        netMinor: s.net_minor as string,
        summary: s.summary as never,
        dailyWages: s.daily_wages as never,
        lines: lines.rows.map((l) => ({
          code: l.code as string,
          amountMinor: l.amount_minor as string,
          date: (l.date as string | null) ?? null,
          assignmentId: (l.assignment_id as string | null) ?? null,
          adjustmentId: (l.adjustment_id as string | null) ?? null,
          quantity: l.quantity as number,
          detail: (l.detail as Record<string, string | number>) ?? {},
          waived: (l.waived as { reason: string; originalMinor: string } | null) ?? null,
        })),
        note: s.locked_at
          ? `Closed on ${new Date(s.locked_at as string).toISOString().slice(0, 10)}`
          : undefined,
      });
      const slug = (staff.badgeNumber ?? staff.fullName ?? "staff").replace(/[^A-Za-z0-9-]+/g, "-");
      return { filename: `payslip-${key}-${slug}.pdf`, contentType: "application/pdf", body };
    });
  }

  // ── "Ask about my pay" ─────────────────────────────────────────────────────────────────────

  listQuestions(p: TenantPrincipal, open: boolean) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const r = await tx.execute<Row>(sql`
        SELECT q.id, q.user_id, u.full_name, u.badge_number, q.period, q.message, q.created_at,
               q.answered_at, q.answer
          FROM pay_questions q JOIN users u ON u.id = q.user_id
         WHERE ${open ? sql`q.answered_at IS NULL` : sql`true`}
         ORDER BY q.created_at DESC LIMIT 200`);
      return r.rows.map(camel);
    });
  }

  answerQuestion(p: TenantPrincipal, id: string, answer: string, reqCtx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const r = await tx.execute<{ user_id: string }>(sql`
        UPDATE pay_questions SET answer = ${answer}, answered_at = now(), answered_by = ${p.userId}::uuid
         WHERE id = ${id}::uuid RETURNING user_id`);
      if (!r.rows[0]) throw new AppProblem("NOT_FOUND");
      await this.record(tx, p, reqCtx, "pay.question_answered", "user", r.rows[0].user_id, {
        questionId: id,
      });
      return { ok: true };
    });
  }

  // ── the guard's own pay (self.pay) ─────────────────────────────────────────────────────────

  myPay(p: TenantPrincipal, key?: string) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const ctx: PayContext = await loadPayContext(tx, p.tenantId);
      const ym = key ? this.period(key) : localToday(new Date(), ctx.timezone);
      const month = await this.guardMonthIn(tx, ctx, { year: ym.year, month: ym.month }, p.userId, {
        forGuard: true,
      });
      const slips = await tx.execute<Row>(sql`
        SELECT ps.id, pp.year, pp.month, ps.net_minor::text, ps.currency, ps.created_at
          FROM payslips ps JOIN pay_periods pp ON pp.id = ps.period_id
         WHERE ps.user_id = ${p.userId}::uuid ORDER BY pp.year DESC, pp.month DESC LIMIT 24`);
      const questions = await tx.execute<Row>(sql`
        SELECT id, period, message, created_at, answered_at, answer FROM pay_questions
         WHERE user_id = ${p.userId}::uuid ORDER BY created_at DESC LIMIT 20`);
      return {
        ...month,
        payslips: slips.rows.map((s) => ({
          id: s.id,
          period: periodKey({ year: s.year as number, month: s.month as number }),
          netMinor: s.net_minor,
          currency: s.currency,
          createdAt: s.created_at,
        })),
        questions: questions.rows.map(camel),
      };
    });
  }

  askQuestion(p: TenantPrincipal, input: PayQuestionInput, reqCtx: RequestCtx) {
    return this.tenantDb.run(p.tenantId, async (tx) => {
      const recent = await tx.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM pay_questions
         WHERE user_id = ${p.userId}::uuid AND created_at > now() - interval '1 day'`);
      if ((recent.rows[0]?.n ?? 0) >= 5)
        throw new AppProblem(
          "RATE_LIMITED",
          "You have sent 5 questions today. Please wait for an answer",
        );
      const id = newId();
      await tx.execute(sql`
        INSERT INTO pay_questions (id, tenant_id, user_id, period, message)
        VALUES (${id}::uuid, ${p.tenantId}::uuid, ${p.userId}::uuid, ${input.period}, ${input.message})`);
      await this.record(tx, p, reqCtx, "pay.question_asked", "user", p.userId, {
        questionId: id,
        period: input.period,
      });
      return { id };
    });
  }
}
