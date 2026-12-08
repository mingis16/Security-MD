/**
 * The SaaS business layer (spec §12.4, Phase 9, DECISIONS D-098 …):
 * - a nightly usage meter (one `usage_daily` row per company per day, company time);
 * - monthly draft invoices from that meter (average active guards per day × price, D-099);
 * - issuing, payments and voids (manual billing; online payment is not built);
 * - the late-payment steps: past due → paused for non-payment after the company's grace days,
 *   back to active when paid (D-100, D-101), and trial reminders.
 *
 * Invoices, payments and company status are written with the PLATFORM connection (the app role may
 * only read them); the meter is written per company with the app role under RLS.
 */
import {
  addDays,
  type CompanyBillingState,
  daysInMonth,
  type DunningChange,
  dunningAction,
  type EffectivePlan,
  effectivePlan,
  guardsCharge,
  hundredthsText,
  type InvoiceLine,
  localDateOf,
  PlanFeatures,
  PlanLimits,
  type SuspendedFor,
  type TenantBillingStatus,
  zonedToUtc,
} from "@guardops/shared";
import { sql } from "drizzle-orm";
import { type Db, newId, type Tx, withTenant } from "../client";
import { maskEmail } from "./client-report";
import { monthName, moneyText } from "../pdf";
import { platformAuditLogs } from "../schema";
import type { ObjectStore } from "../storage";

const DAY = 86_400_000;

// ── plans ──────────────────────────────────────────────────────────────────────────────────────────

export interface PlanRow {
  code: string;
  name: string;
  description: string;
  isTrial: boolean;
  prices: Record<string, string>;
  features: PlanFeatures;
  limits: PlanLimits;
  archivedAt: Date | null;
}

type RawPlan = {
  code: string;
  name: string;
  description: string;
  is_trial: boolean;
  prices: Record<string, string> | null;
  features: unknown;
  limits: unknown;
  archived_at: Date | string | null;
};

function toPlan(r: RawPlan): PlanRow {
  return {
    code: r.code,
    name: r.name,
    description: r.description,
    isTrial: r.is_trial,
    prices: r.prices ?? {},
    // Parse with defaults so a hand-edited row never breaks the apps.
    features: PlanFeatures.parse({
      clientPortal: false,
      whatsapp: false,
      sms: false,
      patrolPhotoNotes: false,
      patrolVoiceNotes: false,
      faceMatch: false,
      ...(r.features as object),
    }),
    limits: PlanLimits.parse({
      maxGuards: null,
      messageQuotaMonthly: 0,
      photoRetentionDaysMax: 90,
      ...(r.limits as object),
    }),
    archivedAt: r.archived_at ? new Date(r.archived_at) : null,
  };
}

/** Works for both connections (companies may read plans). */
export async function loadPlan(tx: Tx | Db, code: string): Promise<PlanRow | null> {
  const r = await tx.execute<RawPlan>(sql`
    SELECT code, name, description, is_trial, prices, features, limits, archived_at
      FROM plans WHERE code = ${code}`);
  return r.rows[0] ? toPlan(r.rows[0]) : null;
}

export async function listPlans(tx: Tx | Db): Promise<PlanRow[]> {
  const r = await tx.execute<RawPlan>(sql`
    SELECT code, name, description, is_trial, prices, features, limits, archived_at
      FROM plans ORDER BY is_trial DESC, archived_at NULLS FIRST, code`);
  return r.rows.map(toPlan);
}

/** The plan as it applies to one company (plan + that company's overrides). */
export async function loadEffectivePlan(
  tx: Tx | Db,
  tenantId: string,
): Promise<EffectivePlan | null> {
  const r = await tx.execute<{ plan_code: string; plan_overrides: unknown }>(sql`
    SELECT plan_code, plan_overrides FROM tenants WHERE id = ${tenantId}::uuid`);
  const t = r.rows[0];
  if (!t) return null;
  const plan = await loadPlan(tx, t.plan_code);
  if (!plan) return null;
  return effectivePlan(plan, t.plan_overrides as never);
}

/** The plan of the company the transaction runs for (app role: RLS shows only that company). */
export async function currentTenantPlan(tx: Tx): Promise<EffectivePlan | null> {
  const r = await tx.execute<{ id: string }>(
    sql`SELECT id FROM tenants WHERE id = app.current_tenant_id()`,
  );
  const id = r.rows[0]?.id;
  return id ? loadEffectivePlan(tx, id) : null;
}

/** Guard accounts in use (not switched off) against the plan limit (null = no limit). */
export async function guardRoom(
  tx: Tx,
): Promise<{ limit: number | null; used: number; left: number }> {
  const plan = await currentTenantPlan(tx);
  const r = await tx.execute<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM users
     WHERE role = 'GUARD' AND status = 'active' AND deleted_at IS NULL`);
  const used = r.rows[0]?.n ?? 0;
  const limit = plan?.limits.maxGuards ?? null;
  return {
    limit,
    used,
    left: limit === null ? Number.POSITIVE_INFINITY : Math.max(0, limit - used),
  };
}

/** Plain words when the guard limit is reached. */
export const guardLimitText = (limit: number) =>
  `Your plan allows up to ${limit} guards. Switch off guards who left, or ask GuardOps for a bigger plan.`;

// ── usage meter ────────────────────────────────────────────────────────────────────────────────────

export interface UsageRow {
  date: string;
  activeGuards: number;
  guardAccounts: number;
  sites: number;
  storageBytes: number | null;
  messages: number;
  lastActivityAt: Date | null;
  status: string;
  planCode: string;
  billable: boolean;
}

/** Counts for one company-day. Run under the company (app role, RLS). */
export async function measureUsage(
  tx: Tx,
  tenantId: string,
  date: string,
): Promise<Omit<UsageRow, "storageBytes">> {
  const t = await tx.execute<{ timezone: string; status: string; plan_code: string }>(sql`
    SELECT timezone, status, plan_code FROM tenants WHERE id = ${tenantId}::uuid`);
  const row = t.rows[0];
  if (!row) throw new Error("company not found");
  const plan = await loadPlan(tx, row.plan_code);
  const from = zonedToUtc(date, "00:00", row.timezone);
  const to = zonedToUtc(addDays(date, 1), "00:00", row.timezone);
  const r = await tx.execute<{
    active_guards: number;
    guard_accounts: number;
    sites: number;
    messages: number;
    last_activity_at: Date | string | null;
  }>(sql`
    SELECT
      (SELECT count(DISTINCT guard_id)::int FROM shift_assignments
        WHERE start_at >= ${from} AND start_at < ${to}
          AND status NOT IN ('replaced', 'cancelled', 'on_leave')) AS active_guards,
      (SELECT count(*)::int FROM users
        WHERE role = 'GUARD' AND status = 'active' AND deleted_at IS NULL) AS guard_accounts,
      (SELECT count(*)::int FROM sites WHERE deleted_at IS NULL) AS sites,
      (SELECT count(*)::int FROM notifications_log
        WHERE billable AND created_at >= ${from} AND created_at < ${to}) AS messages,
      (SELECT max(last_used_at) FROM sessions) AS last_activity_at`);
  const c = r.rows[0]!;
  return {
    date,
    activeGuards: c.active_guards,
    guardAccounts: c.guard_accounts,
    sites: c.sites,
    messages: c.messages,
    lastActivityAt: c.last_activity_at ? new Date(c.last_activity_at) : null,
    status: row.status,
    planCode: row.plan_code,
    // Trial days and archived companies are never invoiced.
    billable: !(plan?.isTrial ?? true) && row.status !== "archived",
  };
}

export async function writeUsage(tx: Tx, tenantId: string, u: UsageRow): Promise<void> {
  await tx.execute(sql`
    INSERT INTO usage_daily (tenant_id, date, active_guards, guard_accounts, sites, storage_bytes,
                             messages, last_activity_at, status, plan_code, billable)
    VALUES (${tenantId}::uuid, ${u.date}::date, ${u.activeGuards}, ${u.guardAccounts}, ${u.sites},
            ${u.storageBytes}, ${u.messages}, ${u.lastActivityAt}, ${u.status}, ${u.planCode},
            ${u.billable})
    ON CONFLICT (tenant_id, date) DO UPDATE SET
      active_guards = EXCLUDED.active_guards, guard_accounts = EXCLUDED.guard_accounts,
      sites = EXCLUDED.sites, storage_bytes = EXCLUDED.storage_bytes, messages = EXCLUDED.messages,
      last_activity_at = EXCLUDED.last_activity_at, status = EXCLUDED.status,
      plan_code = EXCLUDED.plan_code, billable = EXCLUDED.billable`);
}

/** How many days back the meter fills in when the worker was off. */
export const USAGE_CATCH_UP_DAYS = 7;

/**
 * One company: write the days (up to yesterday, company time) that have no row yet, at most
 * `USAGE_CATCH_UP_DAYS` back and never before the company existed. Storage is measured once, for
 * the newest day only (listing a bucket is slow).
 */
export async function meterCompany(
  tx: Tx,
  tenantId: string,
  now: Date,
  opts: { store?: ObjectStore | null } = {},
): Promise<string[]> {
  const t = await tx.execute<{ timezone: string; created_at: Date | string }>(sql`
    SELECT timezone, created_at FROM tenants WHERE id = ${tenantId}::uuid`);
  const row = t.rows[0];
  if (!row) return [];
  const today = localDateOf(now, row.timezone);
  const created = localDateOf(new Date(row.created_at), row.timezone);
  const first = [addDays(today, -USAGE_CATCH_UP_DAYS), created].sort().at(-1)!;
  const have = await tx.execute<{ date: string }>(sql`
    SELECT date::text AS date FROM usage_daily WHERE date >= ${first}::date AND date < ${today}::date`);
  const done = new Set(have.rows.map((r) => r.date));
  const missing: string[] = [];
  for (let d = first; d < today; d = addDays(d, 1)) if (!done.has(d)) missing.push(d);
  const newest = addDays(today, -1);
  for (const date of missing) {
    let storageBytes: number | null = null;
    if (date === newest && opts.store?.sizeOfPrefix) {
      try {
        storageBytes = await opts.store.sizeOfPrefix(`tenants/${tenantId}/`);
      } catch {
        storageBytes = null; // a storage hiccup must not stop the meter
      }
    }
    await writeUsage(tx, tenantId, { ...(await measureUsage(tx, tenantId, date)), storageBytes });
  }
  return missing;
}

/** Companies the meter and the late-payment steps look at (a cross-company read; audited daily). */
async function liveTenantIds(platformDb: Db, includeArchived = false): Promise<string[]> {
  const r = await platformDb.execute<{ id: string }>(sql`
    SELECT id FROM tenants WHERE deleted_at IS NULL
       ${includeArchived ? sql`` : sql`AND status <> 'archived'`}
     ORDER BY created_at`);
  return r.rows.map((x) => x.id);
}

export interface BillingTickOptions {
  /** Returns true the first time it is called for a day (Redis), so the cross-company read is
   *  written to the platform audit log once a day. */
  audit?: (day: string) => Promise<boolean>;
  onError?: (tenantId: string, err: Error) => void;
}

async function auditOnce(
  platformDb: Db,
  now: Date,
  action: string,
  data: Record<string, unknown>,
  opts: BillingTickOptions,
) {
  const day = now.toISOString().slice(0, 10);
  if (!opts.audit || !(await opts.audit(day))) return;
  await platformDb.insert(platformAuditLogs).values({
    id: newId(),
    actorType: "system",
    actorId: null,
    actorName: "worker",
    action,
    data: { day, ...data },
  });
}

export async function runUsageTick(
  appDb: Db,
  platformDb: Db,
  now: Date,
  opts: BillingTickOptions & { store?: ObjectStore | null } = {},
): Promise<{ tenants: number; days: number }> {
  const ids = await liveTenantIds(platformDb);
  await auditOnce(
    platformDb,
    now,
    "billing.usage_day",
    { tenants: ids.length, note: "reads company ids for the usage meter" },
    opts,
  );
  let days = 0;
  for (const id of ids) {
    try {
      const written = await withTenant(appDb, id, (tx) =>
        meterCompany(tx, id, now, { store: opts.store }),
      );
      days += written.length;
    } catch (err) {
      opts.onError?.(id, err as Error);
    }
  }
  return { tenants: ids.length, days };
}

/** Usage of one month so far (company view and console). */
export async function monthUsage(
  tx: Tx | Db,
  tenantId: string,
  year: number,
  month: number,
): Promise<{
  days: UsageRow[];
  billableGuardDays: number;
  daysInMonth: number;
  averageHundredths: number;
}> {
  const first = `${year}-${String(month).padStart(2, "0")}-01`;
  const n = daysInMonth(year, month);
  const r = await tx.execute<{
    date: string;
    active_guards: number;
    guard_accounts: number;
    sites: number;
    storage_bytes: string | null;
    messages: number;
    last_activity_at: Date | string | null;
    status: string;
    plan_code: string;
    billable: boolean;
  }>(sql`
    SELECT date::text AS date, active_guards, guard_accounts, sites, storage_bytes::text AS storage_bytes,
           messages, last_activity_at, status, plan_code, billable
      FROM usage_daily
     WHERE tenant_id = ${tenantId}::uuid AND date >= ${first}::date
       AND date < (${first}::date + interval '1 month')
     ORDER BY date`);
  const days = r.rows.map((x) => ({
    date: x.date,
    activeGuards: x.active_guards,
    guardAccounts: x.guard_accounts,
    sites: x.sites,
    storageBytes: x.storage_bytes === null ? null : Number(x.storage_bytes),
    messages: x.messages,
    lastActivityAt: x.last_activity_at ? new Date(x.last_activity_at) : null,
    status: x.status,
    planCode: x.plan_code,
    billable: x.billable,
  }));
  const billableGuardDays = days.filter((d) => d.billable).reduce((s, d) => s + d.activeGuards, 0);
  return {
    days,
    billableGuardDays,
    daysInMonth: n,
    averageHundredths: guardsCharge(0n, billableGuardDays, n).averageHundredths,
  };
}

// ── invoices ───────────────────────────────────────────────────────────────────────────────────────

export type InvoiceStatus = "draft" | "issued" | "paid" | "void";

export interface InvoiceRow {
  id: string;
  tenantId: string;
  number: string | null;
  year: number;
  month: number;
  status: InvoiceStatus;
  currency: string;
  planCode: string;
  lines: InvoiceLine[];
  totalMinor: string;
  paidMinor: string;
  activeGuardDays: number;
  problem: string | null;
  issuedAt: Date | null;
  dueAt: Date | null;
  paidAt: Date | null;
  voidedAt: Date | null;
  voidReason: string | null;
  createdAt: Date;
}

type RawInvoice = {
  id: string;
  tenant_id: string;
  number: string | null;
  year: number;
  month: number;
  status: InvoiceStatus;
  currency: string;
  plan_code: string;
  lines: InvoiceLine[];
  total_minor: string;
  paid_minor: string;
  active_guard_days: number;
  problem: string | null;
  issued_at: Date | string | null;
  due_at: Date | string | null;
  paid_at: Date | string | null;
  voided_at: Date | string | null;
  void_reason: string | null;
  created_at: Date | string;
};

const d = (v: Date | string | null) => (v ? new Date(v) : null);

function toInvoice(r: RawInvoice): InvoiceRow {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    number: r.number,
    year: r.year,
    month: r.month,
    status: r.status,
    currency: r.currency,
    planCode: r.plan_code,
    lines: r.lines ?? [],
    totalMinor: String(r.total_minor),
    paidMinor: String(r.paid_minor),
    activeGuardDays: r.active_guard_days,
    problem: r.problem,
    issuedAt: d(r.issued_at),
    dueAt: d(r.due_at),
    paidAt: d(r.paid_at),
    voidedAt: d(r.voided_at),
    voidReason: r.void_reason,
    createdAt: new Date(r.created_at),
  };
}

const INVOICE_COLUMNS = sql`id, tenant_id, number, year, month, status, currency, plan_code, lines,
  total_minor::text AS total_minor, paid_minor::text AS paid_minor, active_guard_days, problem,
  issued_at, due_at, paid_at, voided_at, void_reason, created_at`;

export async function getInvoice(
  tx: Tx | Db,
  invoiceId: string,
  opts: { forUpdate?: boolean } = {},
): Promise<InvoiceRow | null> {
  const r = await tx.execute<RawInvoice>(sql`
    SELECT ${INVOICE_COLUMNS} FROM invoices WHERE id = ${invoiceId}::uuid
    ${opts.forUpdate ? sql`FOR UPDATE` : sql``}`);
  return r.rows[0] ? toInvoice(r.rows[0]) : null;
}

export async function listInvoices(
  tx: Tx | Db,
  where: { tenantId?: string; status?: InvoiceStatus; limit?: number } = {},
): Promise<(InvoiceRow & { companyName: string })[]> {
  const conds = [sql`true`];
  if (where.tenantId) conds.push(sql`i.tenant_id = ${where.tenantId}::uuid`);
  if (where.status) conds.push(sql`i.status = ${where.status}`);
  const r = await tx.execute<RawInvoice & { company_name: string }>(sql`
    SELECT i.id, i.tenant_id, i.number, i.year, i.month, i.status, i.currency, i.plan_code, i.lines,
           i.total_minor::text AS total_minor, i.paid_minor::text AS paid_minor, i.active_guard_days,
           i.problem, i.issued_at, i.due_at, i.paid_at, i.voided_at, i.void_reason, i.created_at,
           t.name AS company_name
      FROM invoices i JOIN tenants t ON t.id = i.tenant_id
     WHERE ${sql.join(conds, sql` AND `)}
     ORDER BY i.year DESC, i.month DESC, i.created_at DESC
     LIMIT ${where.limit ?? 200}`);
  return r.rows.map((x) => ({ ...toInvoice(x), companyName: x.company_name }));
}

/** Why an invoice action was refused (the API maps these to plain messages). */
export class InvoiceProblem extends Error {
  constructor(
    readonly code:
      | "not_found"
      | "not_draft"
      | "not_issued"
      | "has_problem"
      | "negative_total"
      | "more_than_owed"
      | "has_payments"
      | "nothing_to_invoice"
      | "already_issued",
  ) {
    super(code);
  }
}

const periodText = (year: number, month: number) => `${year}-${String(month).padStart(2, "0")}`;

/**
 * Build (or rebuild) the draft for one company-month from the meter (PLATFORM connection).
 * Guard lines are one per plan used that month (a company may change plan mid-month); lines added by
 * hand are kept. Returns null when there is nothing billable (e.g. the whole month was on trial).
 * An issued or paid invoice is never changed.
 */
export async function generateDraftInvoice(
  ptx: Tx,
  tenantId: string,
  year: number,
  month: number,
): Promise<InvoiceRow | null> {
  const t = await ptx.execute<{ currency: string; plan_code: string }>(sql`
    SELECT currency, plan_code FROM tenants WHERE id = ${tenantId}::uuid`);
  const tenant = t.rows[0];
  if (!tenant) throw new InvoiceProblem("not_found");
  const first = `${periodText(year, month)}-01`;
  const days = daysInMonth(year, month);
  const groups = await ptx.execute<{ plan_code: string; guard_days: number }>(sql`
    SELECT plan_code, sum(active_guards)::int AS guard_days FROM usage_daily
     WHERE tenant_id = ${tenantId}::uuid AND billable
       AND date >= ${first}::date AND date < (${first}::date + interval '1 month')
     GROUP BY plan_code ORDER BY sum(active_guards) DESC, plan_code`);
  const existingR = await ptx.execute<RawInvoice>(sql`
    SELECT ${INVOICE_COLUMNS} FROM invoices
     WHERE tenant_id = ${tenantId}::uuid AND year = ${year} AND month = ${month} AND status <> 'void'
     FOR UPDATE`);
  const existing = existingR.rows[0] ? toInvoice(existingR.rows[0]) : null;
  if (existing && existing.status !== "draft") return existing;
  if (!groups.rows.length && !existing) return null;

  const currency = tenant.currency;
  let problem: string | null = null;
  let guardDays = 0;
  const guardLines: InvoiceLine[] = [];
  for (const g of groups.rows) {
    guardDays += g.guard_days;
    const plan = await loadPlan(ptx, g.plan_code);
    const price = plan?.prices[currency];
    const name = plan?.name ?? g.plan_code;
    if (price === undefined) {
      problem = "no_price";
      const avg = guardsCharge(0n, g.guard_days, days).averageHundredths;
      guardLines.push({
        kind: "guards",
        description: `${name} plan: average ${hundredthsText(avg)} active guards a day in ${monthName(periodText(year, month))} (no ${currency} price set)`,
        quantityHundredths: avg,
        unitMinor: null,
        amountMinor: "0",
      });
      continue;
    }
    const c = guardsCharge(BigInt(price), g.guard_days, days);
    guardLines.push({
      kind: "guards",
      description: `${name} plan: average ${hundredthsText(c.averageHundredths)} active guards a day in ${monthName(periodText(year, month))} × ${moneyText(price, currency)} per guard`,
      quantityHundredths: c.averageHundredths,
      unitMinor: price,
      amountMinor: c.amountMinor.toString(),
    });
  }
  const manual = existing?.lines.filter((l) => l.kind === "manual") ?? [];
  const lines = [...guardLines, ...manual];
  const total = lines.reduce((s, l) => s + BigInt(l.amountMinor), 0n);
  const planCode = groups.rows[0]?.plan_code ?? existing?.planCode ?? tenant.plan_code;

  if (existing) {
    const same =
      JSON.stringify(existing.lines) === JSON.stringify(lines) &&
      existing.problem === problem &&
      existing.currency === currency;
    if (same) return existing;
    const r = await ptx.execute<RawInvoice>(sql`
      UPDATE invoices SET lines = ${JSON.stringify(lines)}::jsonb, total_minor = ${total.toString()}::bigint,
             active_guard_days = ${guardDays}, problem = ${problem}, currency = ${currency},
             plan_code = ${planCode}
       WHERE id = ${existing.id}::uuid
       RETURNING ${INVOICE_COLUMNS}`);
    return toInvoice(r.rows[0]!);
  }
  const r = await ptx.execute<RawInvoice>(sql`
    INSERT INTO invoices (id, tenant_id, year, month, status, currency, plan_code, lines, total_minor,
                          active_guard_days, problem)
    VALUES (${newId()}::uuid, ${tenantId}::uuid, ${year}, ${month}, 'draft', ${currency}, ${planCode},
            ${JSON.stringify(lines)}::jsonb, ${total.toString()}::bigint, ${guardDays}, ${problem})
    RETURNING ${INVOICE_COLUMNS}`);
  return toInvoice(r.rows[0]!);
}

/** Replace the hand-added lines of a draft (discounts, set-up fees…). Amounts are minor units. */
export async function setManualLines(
  ptx: Tx,
  invoiceId: string,
  manual: { description: string; amountMinor: bigint }[],
): Promise<InvoiceRow> {
  const inv = await getInvoice(ptx, invoiceId, { forUpdate: true });
  if (!inv) throw new InvoiceProblem("not_found");
  if (inv.status !== "draft") throw new InvoiceProblem("not_draft");
  const lines: InvoiceLine[] = [
    ...inv.lines.filter((l) => l.kind === "guards"),
    ...manual.map((m) => ({
      kind: "manual" as const,
      description: m.description,
      quantityHundredths: null,
      unitMinor: null,
      amountMinor: m.amountMinor.toString(),
    })),
  ];
  const total = lines.reduce((s, l) => s + BigInt(l.amountMinor), 0n);
  const r = await ptx.execute<RawInvoice>(sql`
    UPDATE invoices SET lines = ${JSON.stringify(lines)}::jsonb, total_minor = ${total.toString()}::bigint
     WHERE id = ${invoiceId}::uuid RETURNING ${INVOICE_COLUMNS}`);
  return toInvoice(r.rows[0]!);
}

/**
 * Issue a draft: give it the next number ("INV-2026-000123", one sequence for the platform so
 * numbers never repeat) and a due date `invoice_due_days` after today. A zero total is marked paid.
 */
export async function issueInvoice(ptx: Tx, invoiceId: string, now: Date): Promise<InvoiceRow> {
  const inv = await getInvoice(ptx, invoiceId, { forUpdate: true });
  if (!inv) throw new InvoiceProblem("not_found");
  if (inv.status !== "draft") throw new InvoiceProblem("not_draft");
  if (inv.problem) throw new InvoiceProblem("has_problem");
  if (BigInt(inv.totalMinor) < 0n) throw new InvoiceProblem("negative_total");
  const t = await ptx.execute<{ invoice_due_days: number }>(sql`
    SELECT invoice_due_days FROM tenants WHERE id = ${inv.tenantId}::uuid`);
  const dueDays = t.rows[0]?.invoice_due_days ?? 14;
  const seq = await ptx.execute<{ n: string }>(
    sql`SELECT nextval('invoice_number_seq')::text AS n`,
  );
  const number = `INV-${now.getUTCFullYear()}-${seq.rows[0]!.n.padStart(6, "0")}`;
  const due = new Date(now.getTime() + dueDays * DAY);
  const zero = BigInt(inv.totalMinor) === 0n;
  const r = await ptx.execute<RawInvoice>(sql`
    UPDATE invoices SET number = ${number}, status = ${zero ? "paid" : "issued"}, issued_at = ${now},
           due_at = ${due}, paid_at = ${zero ? now : null}
     WHERE id = ${invoiceId}::uuid RETURNING ${INVOICE_COLUMNS}`);
  return toInvoice(r.rows[0]!);
}

export interface PaymentRow {
  id: string;
  invoiceId: string;
  amountMinor: string;
  method: string;
  reference: string;
  paidOn: string;
  note: string | null;
  createdAt: Date;
}

export async function listPayments(
  tx: Tx | Db,
  where: { tenantId?: string; invoiceId?: string },
): Promise<PaymentRow[]> {
  const conds = [sql`true`];
  if (where.tenantId) conds.push(sql`tenant_id = ${where.tenantId}::uuid`);
  if (where.invoiceId) conds.push(sql`invoice_id = ${where.invoiceId}::uuid`);
  const r = await tx.execute<{
    id: string;
    invoice_id: string;
    amount_minor: string;
    method: string;
    reference: string;
    paid_on: string;
    note: string | null;
    created_at: Date | string;
  }>(sql`
    SELECT id, invoice_id, amount_minor::text AS amount_minor, method, reference, paid_on::text AS paid_on,
           note, created_at
      FROM invoice_payments WHERE ${sql.join(conds, sql` AND `)} ORDER BY created_at DESC LIMIT 500`);
  return r.rows.map((x) => ({
    id: x.id,
    invoiceId: x.invoice_id,
    amountMinor: String(x.amount_minor),
    method: x.method,
    reference: x.reference,
    paidOn: x.paid_on,
    note: x.note,
    createdAt: new Date(x.created_at),
  }));
}

/**
 * Record money received (bank or mobile-money reference). When the invoice is fully paid it becomes
 * "paid" and the late-payment steps run at once, so a paused company is reactivated straight away.
 */
export async function recordInvoicePayment(
  ptx: Tx,
  input: {
    invoiceId: string;
    amountMinor: bigint;
    method: "bank" | "mobile_money" | "cash" | "other";
    reference: string;
    paidOn: string;
    note?: string | null;
    recordedBy?: string | null;
  },
  now: Date,
): Promise<{ invoice: InvoiceRow; payment: PaymentRow; statusChange: AppliedDunning | null }> {
  const inv = await getInvoice(ptx, input.invoiceId, { forUpdate: true });
  if (!inv) throw new InvoiceProblem("not_found");
  if (inv.status !== "issued") throw new InvoiceProblem("not_issued");
  const owed = BigInt(inv.totalMinor) - BigInt(inv.paidMinor);
  if (input.amountMinor <= 0n || input.amountMinor > owed)
    throw new InvoiceProblem("more_than_owed");
  const id = newId();
  await ptx.execute(sql`
    INSERT INTO invoice_payments (id, tenant_id, invoice_id, amount_minor, method, reference, paid_on, note, recorded_by)
    VALUES (${id}::uuid, ${inv.tenantId}::uuid, ${inv.id}::uuid, ${input.amountMinor.toString()}::bigint,
            ${input.method}, ${input.reference}, ${input.paidOn}::date, ${input.note ?? null},
            ${input.recordedBy ?? null})`);
  const paid = BigInt(inv.paidMinor) + input.amountMinor;
  const full = paid >= BigInt(inv.totalMinor);
  const r = await ptx.execute<RawInvoice>(sql`
    UPDATE invoices SET paid_minor = ${paid.toString()}::bigint,
           status = ${full ? "paid" : "issued"}, paid_at = ${full ? now : null}
     WHERE id = ${inv.id}::uuid RETURNING ${INVOICE_COLUMNS}`);
  const statusChange = await applyDunning(ptx, inv.tenantId, now);
  const [payment] = await listPayments(ptx, { invoiceId: inv.id });
  return { invoice: toInvoice(r.rows[0]!), payment: payment!, statusChange };
}

/** Cancel a draft or an unpaid issued invoice, with a reason. Paid money is never voided. */
export async function voidInvoice(
  ptx: Tx,
  invoiceId: string,
  reason: string,
  now: Date,
): Promise<{ invoice: InvoiceRow; statusChange: AppliedDunning | null }> {
  const inv = await getInvoice(ptx, invoiceId, { forUpdate: true });
  if (!inv) throw new InvoiceProblem("not_found");
  if (inv.status === "paid" || inv.status === "void") throw new InvoiceProblem("not_issued");
  if (BigInt(inv.paidMinor) > 0n) throw new InvoiceProblem("has_payments");
  const r = await ptx.execute<RawInvoice>(sql`
    UPDATE invoices SET status = 'void', voided_at = ${now}, void_reason = ${reason}
     WHERE id = ${invoiceId}::uuid RETURNING ${INVOICE_COLUMNS}`);
  const statusChange = await applyDunning(ptx, inv.tenantId, now);
  return { invoice: toInvoice(r.rows[0]!), statusChange };
}

/** The month before the company's current local month. */
export function previousMonthOf(now: Date, timezone: string): { year: number; month: number } {
  const today = localDateOf(now, timezone);
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  return m === 1 ? { year: y - 1, month: 12 } : { year: y, month: m - 1 };
}

/**
 * Drafts for last month (worker, hourly). A company's draft is made once the meter has the last day
 * of that month (or from the 3rd, in case that day can never be measured), and refreshed until the
 * platform issues it.
 */
export async function runDraftInvoices(
  platformDb: Db,
  now: Date,
  opts: BillingTickOptions = {},
): Promise<{ tenants: number; drafts: number }> {
  const r = await platformDb.execute<{ id: string; timezone: string }>(sql`
    SELECT DISTINCT t.id, t.timezone FROM tenants t JOIN usage_daily u ON u.tenant_id = t.id
     WHERE u.billable AND u.date >= (now()::date - 70) AND t.deleted_at IS NULL`);
  await auditOnce(
    platformDb,
    now,
    "billing.drafts_day",
    { tenants: r.rows.length, note: "reads billable usage to draft invoices" },
    opts,
  );
  let drafts = 0;
  for (const t of r.rows) {
    try {
      const { year, month } = previousMonthOf(now, t.timezone);
      const lastDay = `${periodText(year, month)}-${String(daysInMonth(year, month)).padStart(2, "0")}`;
      const dayOfMonth = Number(localDateOf(now, t.timezone).slice(8, 10));
      const made = await platformDb.transaction(async (tx) => {
        const has = await tx.execute(sql`
          SELECT 1 FROM usage_daily WHERE tenant_id = ${t.id}::uuid AND date = ${lastDay}::date`);
        if (!has.rows.length && dayOfMonth < 3) return null;
        return generateDraftInvoice(tx, t.id, year, month);
      });
      if (made?.status === "draft") drafts++;
    } catch (err) {
      opts.onError?.(t.id, err as Error);
    }
  }
  return { tenants: r.rows.length, drafts };
}

// ── late payment ───────────────────────────────────────────────────────────────────────────────────

export interface AppliedDunning extends DunningChange {
  tenantId: string;
  from: TenantBillingStatus;
}

const REASON_WORDS: Record<DunningChange["reason"], string> = {
  invoice_overdue: "An invoice is past its due date",
  trial_ended: "The free trial has ended",
  unpaid_after_grace: "Paused: an invoice is still unpaid after the grace days",
  paid: "Payment received",
  converted: "Moved to a paid plan",
};

type TenantBillingFacts = {
  status: TenantBillingStatus;
  suspended_for: SuspendedFor;
  trial_ends_at: Date | string | null;
  grace_days: number;
  plan_code: string;
};

async function oldestUnpaidDue(tx: Tx | Db, tenantId: string): Promise<Date | null> {
  const r = await tx.execute<{ due_at: Date | string | null }>(sql`
    SELECT min(due_at) AS due_at FROM invoices WHERE tenant_id = ${tenantId}::uuid AND status = 'issued'`);
  return d(r.rows[0]?.due_at ?? null);
}

/**
 * Move one company to the status `dunningAction` says (PLATFORM connection). Writes the change to
 * the company's audit log (it shows in the console's status history). Manual pauses and archived
 * companies are never touched.
 */
export async function applyDunning(
  ptx: Tx,
  tenantId: string,
  now: Date,
): Promise<AppliedDunning | null> {
  const r = await ptx.execute<TenantBillingFacts>(sql`
    SELECT status, suspended_for, trial_ends_at, grace_days, plan_code FROM tenants
     WHERE id = ${tenantId}::uuid AND deleted_at IS NULL FOR UPDATE`);
  const t = r.rows[0];
  if (!t) return null;
  const plan = await loadPlan(ptx, t.plan_code);
  const change = dunningAction({
    status: t.status,
    suspendedFor: t.suspended_for,
    isTrialPlan: plan?.isTrial ?? false,
    trialEndsAt: d(t.trial_ends_at),
    oldestUnpaidDueAt: await oldestUnpaidDue(ptx, tenantId),
    graceDays: t.grace_days,
    now,
  });
  if (!change) return null;
  await ptx.execute(sql`
    UPDATE tenants SET status = ${change.to}, suspended_for = ${change.suspendedFor},
           status_reason = ${REASON_WORDS[change.reason]}
     WHERE id = ${tenantId}::uuid`);
  await ptx.execute(sql`
    INSERT INTO audit_logs (id, tenant_id, actor_type, actor_name, action, target_type, target_id, data)
    VALUES (${newId()}::uuid, ${tenantId}::uuid, 'system', 'billing', 'company.status_changed', 'company',
            ${tenantId}::uuid, ${JSON.stringify({
              from: t.status,
              to: change.to,
              reason: REASON_WORDS[change.reason],
              code: change.reason,
              automatic: true,
            })}::jsonb)`);
  return { ...change, tenantId, from: t.status };
}

export interface BillingMail {
  logId: string;
  tenantId: string;
  to: string;
  subject: string;
  text: string;
  attachment?: { filename: string; content: Buffer; contentType: string };
}

/**
 * Queue one email to each active owner of a company, once per `dedupKey` (notifications_log).
 * Works with either connection; the platform connection passes RLS.
 */
export async function queueOwnerMails(
  tx: Tx,
  tenantId: string,
  template: string,
  dedupKey: string,
  subject: string,
  text: string,
): Promise<BillingMail[]> {
  const owners = await tx.execute<{ id: string; email: string }>(sql`
    SELECT id, email FROM users
     WHERE tenant_id = ${tenantId}::uuid AND role = 'OWNER' AND status = 'active'
       AND deleted_at IS NULL AND email IS NOT NULL
     ORDER BY created_at`);
  const out: BillingMail[] = [];
  for (const o of owners.rows) {
    const logId = newId();
    const ins = await tx.execute<{ id: string }>(sql`
      INSERT INTO notifications_log (id, tenant_id, user_id, channel, template, dedup_key, status, to_masked)
      VALUES (${logId}::uuid, ${tenantId}::uuid, ${o.id}::uuid, 'email', ${template},
              ${`${dedupKey}:${o.id}`}, 'queued', ${maskEmail(o.email)})
      ON CONFLICT (tenant_id, dedup_key) DO NOTHING RETURNING id`);
    if (ins.rows.length) out.push({ logId, tenantId, to: o.email, subject, text });
  }
  return out;
}

export async function markMailSent(
  db: Db,
  m: { logId: string; tenantId: string },
  r: { ok: boolean; providerId?: string | null; error?: string },
): Promise<void> {
  // notifications_log is a tenant table: write it under the company (works for both connections).
  await withTenant(db, m.tenantId, (tx) =>
    tx.execute(sql`
      UPDATE notifications_log
         SET status = ${r.ok ? "sent" : "failed"}, sent_at = ${r.ok ? new Date() : null},
             provider_id = ${r.providerId ?? null}, error = ${r.error?.slice(0, 500) ?? null}
       WHERE id = ${m.logId}::uuid`),
  );
}

const STATUS_MAIL: Partial<
  Record<
    DunningChange["to"],
    (
      company: string,
      c: AppliedDunning,
      pauseOn: string | null,
    ) => { subject: string; text: string }
  >
> = {
  past_due: (company, c, pauseOn) => ({
    subject: `${company}: payment is overdue`,
    text:
      c.reason === "trial_ended"
        ? `Hello,\n\nThe free trial for ${company} has ended. Please choose a plan and pay to keep using GuardOps.${pauseOn ? `\n\nIf nothing changes, the office will become read-only on ${pauseOn}. Guards keep working.` : ""}`
        : `Hello,\n\nAn invoice for ${company} is past its due date. Please pay it to avoid a pause.${pauseOn ? `\n\nIf it is still unpaid on ${pauseOn}, the office will become read-only. Guards keep working.` : ""}\n\nSee Settings → Plan & billing.`,
  }),
  suspended: (company) => ({
    subject: `${company}: paused for non-payment`,
    text: `Hello,\n\n${company} is paused because a payment is overdue. The office is read-only until it is paid; guards can still clock in, patrol and raise SOS.\n\nSee Settings → Plan & billing for the invoice and how to pay.`,
  }),
  active: (company, c) => ({
    subject: `${company}: thank you, your account is active`,
    text:
      c.reason === "converted"
        ? `Hello,\n\n${company} is now on a paid plan. Thank you.`
        : `Hello,\n\nWe have received your payment. ${company} is fully active again. Thank you.`,
  }),
};

/** The email to owners for a status change (null when none is needed). */
export async function statusChangeMails(
  tx: Tx,
  c: AppliedDunning,
  now: Date,
): Promise<BillingMail[]> {
  const t = await tx.execute<{
    name: string;
    grace_days: number;
    trial_ends_at: Date | string | null;
  }>(sql`
    SELECT name, grace_days, trial_ends_at FROM tenants WHERE id = ${c.tenantId}::uuid`);
  const row = t.rows[0];
  const make = STATUS_MAIL[c.to];
  if (!row || !make) return [];
  let pauseOn: string | null = null;
  if (c.to === "past_due") {
    const since =
      c.reason === "trial_ended" ? d(row.trial_ends_at) : await oldestUnpaidDue(tx, c.tenantId);
    if (since)
      pauseOn = new Date(since.getTime() + row.grace_days * DAY).toISOString().slice(0, 10);
  }
  const m = make(row.name, c, pauseOn);
  return queueOwnerMails(
    tx,
    c.tenantId,
    `billing_${c.to}`,
    `billing:${c.to}:${now.toISOString().slice(0, 10)}`,
    m.subject,
    m.text,
  );
}

/** Trial reminders 7 days and 1 day before the end (once each). */
export async function trialReminderMails(
  tx: Tx,
  tenantId: string,
  now: Date,
): Promise<BillingMail[]> {
  const r = await tx.execute<{
    name: string;
    status: string;
    trial_ends_at: Date | string | null;
    plan_code: string;
  }>(sql`
    SELECT name, status, trial_ends_at, plan_code FROM tenants WHERE id = ${tenantId}::uuid`);
  const t = r.rows[0];
  const ends = d(t?.trial_ends_at ?? null);
  if (!t || t.status !== "trial" || !ends || ends <= now) return [];
  const plan = await loadPlan(tx, t.plan_code);
  if (!plan?.isTrial) return [];
  const left = (ends.getTime() - now.getTime()) / DAY;
  const step = left <= 1 ? 1 : left <= 7 ? 7 : null;
  if (!step) return [];
  const day = ends.toISOString().slice(0, 10);
  return queueOwnerMails(
    tx,
    tenantId,
    "trial_ending",
    `trial_ending:${step}:${day}`,
    step === 1
      ? `${t.name}: your free trial ends tomorrow`
      : `${t.name}: your free trial ends in a week`,
    `Hello,\n\nThe free trial for ${t.name} ends on ${day}. To keep using GuardOps after that, please contact us to choose a plan.\n\nGuards keep working; if nothing is paid, the office becomes read-only after the grace days.`,
  );
}

/**
 * The late-payment tick (worker, hourly): status changes for every company that may move, then the
 * trial reminders. Emails are returned for sending outside the transactions.
 */
export async function runDunningTick(
  platformDb: Db,
  now: Date,
  opts: BillingTickOptions = {},
): Promise<{ tenants: number; changes: AppliedDunning[]; mails: BillingMail[] }> {
  const r = await platformDb.execute<{ id: string }>(sql`
    SELECT id FROM tenants
     WHERE deleted_at IS NULL
       AND (status IN ('trial', 'active', 'past_due') OR (status = 'suspended' AND suspended_for = 'nonpayment'))
     ORDER BY created_at`);
  await auditOnce(
    platformDb,
    now,
    "billing.dunning_day",
    { tenants: r.rows.length, note: "reads company status and unpaid invoices" },
    opts,
  );
  const changes: AppliedDunning[] = [];
  const mails: BillingMail[] = [];
  for (const { id } of r.rows) {
    try {
      await platformDb.transaction(async (tx) => {
        const c = await applyDunning(tx, id, now);
        if (c) {
          changes.push(c);
          mails.push(...(await statusChangeMails(tx, c, now)));
        }
        mails.push(...(await trialReminderMails(tx, id, now)));
      });
    } catch (err) {
      opts.onError?.(id, err as Error);
    }
  }
  return { tenants: r.rows.length, changes, mails };
}

// ── what the company sees ──────────────────────────────────────────────────────────────────────────

/** Banners and Settings → Plan & billing (app role, under the company). */
export async function companyBillingState(
  tx: Tx,
  tenantId: string,
  now: Date,
): Promise<CompanyBillingState | null> {
  const r = await tx.execute<TenantBillingFacts & { plan_overrides: unknown }>(sql`
    SELECT status, suspended_for, trial_ends_at, grace_days, plan_code, plan_overrides
      FROM tenants WHERE id = ${tenantId}::uuid`);
  const t = r.rows[0];
  if (!t) return null;
  const plan = await loadPlan(tx, t.plan_code);
  if (!plan) return null;
  const trialEnds = d(t.trial_ends_at);
  const due = await oldestUnpaidDue(tx, tenantId);
  const overdue = due && due <= now ? due : null;
  const trialOver = plan.isTrial && trialEnds && trialEnds <= now ? trialEnds : null;
  const since = [overdue, trialOver].filter((x): x is Date => !!x).sort((a, b) => +a - +b)[0];
  return {
    status: t.status,
    suspendedFor: t.suspended_for,
    plan: effectivePlan(plan, t.plan_overrides as never),
    trialEndsAt: trialEnds?.toISOString() ?? null,
    owed: since
      ? {
          reason: since === overdue ? "invoice_overdue" : "trial_ended",
          since: since.toISOString(),
          pauseOn: new Date(since.getTime() + t.grace_days * DAY).toISOString(),
        }
      : null,
  };
}

/** Billing details shown on invoices (PLATFORM connection). */
export interface PlatformBillingSettings {
  fromName: string;
  fromAddress: string;
  paymentInstructions: string;
  invoiceFooter: string;
}

export async function platformBillingSettings(
  platformDb: Db | Tx,
): Promise<PlatformBillingSettings> {
  const r = await platformDb.execute<{ value: Partial<PlatformBillingSettings> }>(sql`
    SELECT value FROM platform_settings WHERE key = 'billing'`);
  const v = r.rows[0]?.value ?? {};
  return {
    fromName: v.fromName ?? "GuardOps",
    fromAddress: v.fromAddress ?? "",
    paymentInstructions: v.paymentInstructions ?? "",
    invoiceFooter: v.invoiceFooter ?? "",
  };
}
