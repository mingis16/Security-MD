import { Injectable } from "@nestjs/common";
import {
  applyDunning,
  generateDraftInvoice,
  getInvoice,
  InvoiceProblem,
  type InvoiceRow,
  invoicePdf,
  issueInvoice,
  listInvoices,
  listPayments,
  listPlans,
  loadPlan,
  monthUsage,
  platformBillingSettings,
  queueOwnerMails,
  recordInvoicePayment,
  schema,
  setManualLines,
  statusChangeMails,
  type Tx,
  voidInvoice,
  type BillingMail,
  type InvoiceStatus,
} from "@guardops/db";
import {
  effectivePlan,
  type GenerateInvoiceRequest,
  INVOICE_PROBLEM_WORDS,
  localDateOf,
  parseMoney,
  type PlanInput,
  type PlatformBillingSettingsInput,
  type RecordPaymentInput,
  type SetInvoiceLinesRequest,
  type SetOverridesRequest,
  type SetPlanRequest,
  type SetTermsRequest,
} from "@guardops/shared";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { z } from "zod";
import { AuditService } from "../audit/audit.service.js";
import type { Principal, RequestCtx } from "../auth/principal.js";
import { AppProblem } from "../common/problem.filter.js";
import { PlatformDb } from "../platform/platform-db.service.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import { BillingMailer, BillingProvider } from "./billing-provider.js";

const actor = (p: Principal) => ({ type: "platform" as const, id: p.userId, name: null });

/** Turns db-layer refusals into plain-words API problems. */
async function plain<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof InvoiceProblem)
      throw new AppProblem(
        err.code === "not_found" ? "NOT_FOUND" : "CONFLICT",
        INVOICE_PROBLEM_WORDS[err.code] ?? err.code,
      );
    throw err;
  }
}

export function invoiceView(i: InvoiceRow) {
  return {
    id: i.id,
    tenantId: i.tenantId,
    number: i.number,
    period: `${i.year}-${String(i.month).padStart(2, "0")}`,
    year: i.year,
    month: i.month,
    status: i.status,
    currency: i.currency,
    planCode: i.planCode,
    lines: i.lines,
    totalMinor: i.totalMinor,
    paidMinor: i.paidMinor,
    activeGuardDays: i.activeGuardDays,
    problem: i.problem,
    problemText: i.problem ? (INVOICE_PROBLEM_WORDS[i.problem] ?? i.problem) : null,
    issuedAt: i.issuedAt?.toISOString() ?? null,
    dueAt: i.dueAt?.toISOString() ?? null,
    paidAt: i.paidAt?.toISOString() ?? null,
    voidedAt: i.voidedAt?.toISOString() ?? null,
    voidReason: i.voidReason,
  };
}

/**
 * Platform console → plans, a company's plan & terms, invoices and payments (spec §12.4, Phase 9).
 * Every call goes through PlatformDb (platform role, written to the platform audit log); changes to a
 * company are also written to that company's own audit log.
 */
@Injectable()
export class PlatformBillingService {
  constructor(
    private readonly db: PlatformDb,
    private readonly audit: AuditService,
    private readonly tenantDb: TenantDb,
    private readonly provider: BillingProvider,
    private readonly mail: BillingMailer,
  ) {}

  // ── plans ──────────────────────────────────────────────────────────────────────────────────────

  plans(p: Principal, ctx: RequestCtx) {
    return this.db.run({ actor: actor(p), action: "platform.plans.list", ctx }, async (tx) => {
      const plans = await listPlans(tx);
      const counts = await tx.execute<{ plan_code: string; n: number }>(sql`
        SELECT plan_code, count(*)::int AS n FROM tenants WHERE deleted_at IS NULL GROUP BY plan_code`);
      const by = new Map(counts.rows.map((r) => [r.plan_code, r.n]));
      return plans.map((x) => ({ ...x, companies: by.get(x.code) ?? 0 }));
    });
  }

  async savePlan(p: Principal, input: PlanInput, mode: "create" | "update", ctx: RequestCtx) {
    return this.db.run(
      {
        actor: actor(p),
        action: mode === "create" ? "platform.plan_created" : "platform.plan_changed",
        targetType: "plan",
        data: { code: input.code, prices: input.prices, limits: input.limits },
        ctx,
      },
      async (tx) => {
        const existing = await loadPlan(tx, input.code);
        if (mode === "create" && existing)
          throw new AppProblem("CONFLICT", "A plan with this code already exists");
        if (mode === "update" && !existing) throw new AppProblem("NOT_FOUND");
        if (existing && existing.isTrial !== input.isTrial) {
          const used = await tx.execute(
            sql`SELECT 1 FROM tenants WHERE plan_code = ${input.code} LIMIT 1`,
          );
          if (used.rows.length)
            throw new AppProblem(
              "CONFLICT",
              "Companies use this plan: it cannot change trial/paid",
            );
        }
        await tx
          .insert(schema.plans)
          .values({
            code: input.code,
            name: input.name,
            description: input.description,
            isTrial: input.isTrial,
            prices: input.prices,
            features: input.features,
            limits: input.limits,
          })
          .onConflictDoUpdate({
            target: schema.plans.code,
            set: {
              name: input.name,
              description: input.description,
              isTrial: input.isTrial,
              prices: input.prices,
              features: input.features,
              limits: input.limits,
            },
          });
        // Keep each company's message allowance in step with its plan (unless overridden).
        await tx.execute(sql`
          UPDATE tenants SET message_quota_monthly =
                 coalesce((plan_overrides -> 'limits' ->> 'messageQuotaMonthly')::int, ${input.limits.messageQuotaMonthly})
           WHERE plan_code = ${input.code}`);
        return loadPlan(tx, input.code);
      },
    );
  }

  setPlanArchived(p: Principal, code: string, archived: boolean, ctx: RequestCtx) {
    return this.db.run(
      {
        actor: actor(p),
        action: archived ? "platform.plan_archived" : "platform.plan_restored",
        targetType: "plan",
        data: { code },
        ctx,
      },
      async (tx) => {
        const r = await tx
          .update(schema.plans)
          .set({ archivedAt: archived ? new Date() : null })
          .where(eq(schema.plans.code, code))
          .returning({ code: schema.plans.code });
        if (!r.length) throw new AppProblem("NOT_FOUND");
        return { code, archived };
      },
    );
  }

  // ── one company ────────────────────────────────────────────────────────────────────────────────

  /** Company detail → billing: plan, overrides, terms, usage, invoices, payments, status history. */
  company(p: Principal, tenantId: string, ctx: RequestCtx) {
    return this.db.run(
      {
        actor: actor(p),
        action: "platform.tenant_billing.view",
        targetTenantId: tenantId,
        targetType: "tenant",
        targetId: tenantId,
        ctx,
      },
      async (tx) => {
        const [t] = await tx
          .select()
          .from(schema.tenants)
          .where(and(eq(schema.tenants.id, tenantId), isNull(schema.tenants.deletedAt)));
        if (!t) throw new AppProblem("NOT_FOUND");
        const plan = await loadPlan(tx, t.planCode);
        const today = localDateOf(new Date(), t.timezone);
        const y = Number(today.slice(0, 4));
        const m = Number(today.slice(5, 7));
        const prev = m === 1 ? { y: y - 1, m: 12 } : { y, m: m - 1 };
        const [thisMonth, lastMonth] = await Promise.all([
          monthUsage(tx, tenantId, y, m),
          monthUsage(tx, tenantId, prev.y, prev.m),
        ]);
        const history = await tx
          .select({
            at: schema.auditLogs.createdAt,
            actorType: schema.auditLogs.actorType,
            data: schema.auditLogs.data,
          })
          .from(schema.auditLogs)
          .where(
            and(
              eq(schema.auditLogs.tenantId, tenantId),
              eq(schema.auditLogs.action, "company.status_changed"),
            ),
          )
          .orderBy(desc(schema.auditLogs.createdAt))
          .limit(50);
        const support = await tx
          .select()
          .from(schema.impersonationSessions)
          .where(eq(schema.impersonationSessions.tenantId, tenantId))
          .orderBy(desc(schema.impersonationSessions.startedAt))
          .limit(20);
        return {
          company: {
            id: t.id,
            name: t.name,
            status: t.status,
            suspendedFor: t.suspendedFor,
            statusReason: t.statusReason,
            currency: t.currency,
            timezone: t.timezone,
            trialEndsAt: t.trialEndsAt?.toISOString() ?? null,
            planCode: t.planCode,
            overrides: t.planOverrides,
            invoiceDueDays: t.invoiceDueDays,
            graceDays: t.graceDays,
            messageQuotaMonthly: t.messageQuotaMonthly,
          },
          plan: plan ? effectivePlan(plan, t.planOverrides as never) : null,
          planPrice: plan?.prices[t.currency] ?? null,
          usage: { thisMonth, lastMonth },
          invoices: (await listInvoices(tx, { tenantId })).map(invoiceView),
          payments: await listPayments(tx, { tenantId }),
          statusHistory: history.map((h) => ({
            at: h.at.toISOString(),
            by: h.actorType,
            ...(h.data as Record<string, unknown>),
          })),
          supportSessions: support.map((s) => ({
            id: s.id,
            by: s.platformUserName,
            reason: s.reason,
            startedAt: s.startedAt.toISOString(),
            expiresAt: s.expiresAt.toISOString(),
            endedAt: s.endedAt?.toISOString() ?? null,
            endedBy: s.endedBy,
          })),
        };
      },
    );
  }

  /** Move a company to another plan (e.g. trial → Standard). Converting from a trial makes it active. */
  async setPlan(p: Principal, tenantId: string, input: SetPlanRequest, ctx: RequestCtx) {
    const mails: BillingMail[] = [];
    const out = await this.db.run(
      {
        actor: actor(p),
        action: "platform.tenant_plan_changed",
        targetTenantId: tenantId,
        targetType: "tenant",
        targetId: tenantId,
        reason: input.reason,
        data: { to: input.planCode },
        ctx,
      },
      async (tx) => {
        const before = await this.tenantRow(tx, tenantId);
        const plan = await loadPlan(tx, input.planCode);
        if (!plan) throw new AppProblem("NOT_FOUND", "No such plan");
        if (plan.archivedAt && before.planCode !== plan.code)
          throw new AppProblem("CONFLICT", "This plan is archived");
        const quota = effectivePlan(plan, before.planOverrides as never).limits.messageQuotaMonthly;
        await tx
          .update(schema.tenants)
          .set({
            planCode: plan.code,
            messageQuotaMonthly: quota,
            ...(input.trialEndsAt !== undefined
              ? { trialEndsAt: input.trialEndsAt ? new Date(input.trialEndsAt) : null }
              : {}),
          })
          .where(eq(schema.tenants.id, tenantId));
        await this.audit.record(tx, {
          tenantId,
          actor: actor(p),
          action: "company.plan_changed",
          targetType: "company",
          targetId: tenantId,
          data: { from: before.planCode, to: plan.code, reason: input.reason },
          ctx,
        });
        const change = await applyDunning(tx, tenantId, new Date());
        if (change) mails.push(...(await statusChangeMails(tx, change, new Date())));
        return { planCode: plan.code, messageQuotaMonthly: quota, statusChange: change };
      },
    );
    this.tenantDb.forgetStatus(tenantId);
    await this.mail.sendAll(mails);
    return out;
  }

  async setOverrides(p: Principal, tenantId: string, input: SetOverridesRequest, ctx: RequestCtx) {
    return this.db.run(
      {
        actor: actor(p),
        action: "platform.tenant_overrides_changed",
        targetTenantId: tenantId,
        targetType: "tenant",
        targetId: tenantId,
        reason: input.reason,
        data: { overrides: input.overrides },
        ctx,
      },
      async (tx) => {
        const before = await this.tenantRow(tx, tenantId);
        const plan = await loadPlan(tx, before.planCode);
        if (!plan) throw new AppProblem("NOT_FOUND");
        const quota = effectivePlan(plan, input.overrides).limits.messageQuotaMonthly;
        await tx
          .update(schema.tenants)
          .set({ planOverrides: input.overrides, messageQuotaMonthly: quota })
          .where(eq(schema.tenants.id, tenantId));
        await this.audit.record(tx, {
          tenantId,
          actor: actor(p),
          action: "company.plan_overrides_changed",
          targetType: "company",
          targetId: tenantId,
          data: { from: before.planOverrides, to: input.overrides, reason: input.reason },
          ctx,
        });
        return { overrides: input.overrides, plan: effectivePlan(plan, input.overrides) };
      },
    );
  }

  /** Founder choice (D-100): due and grace days per company, set only by the platform. */
  async setTerms(p: Principal, tenantId: string, input: SetTermsRequest, ctx: RequestCtx) {
    return this.db.run(
      {
        actor: actor(p),
        action: "platform.tenant_terms_changed",
        targetTenantId: tenantId,
        targetType: "tenant",
        targetId: tenantId,
        reason: input.reason,
        data: { invoiceDueDays: input.invoiceDueDays, graceDays: input.graceDays },
        ctx,
      },
      async (tx) => {
        const before = await this.tenantRow(tx, tenantId);
        await tx
          .update(schema.tenants)
          .set({ invoiceDueDays: input.invoiceDueDays, graceDays: input.graceDays })
          .where(eq(schema.tenants.id, tenantId));
        await this.audit.record(tx, {
          tenantId,
          actor: actor(p),
          action: "company.billing_terms_changed",
          targetType: "company",
          targetId: tenantId,
          data: {
            from: { invoiceDueDays: before.invoiceDueDays, graceDays: before.graceDays },
            to: { invoiceDueDays: input.invoiceDueDays, graceDays: input.graceDays },
            reason: input.reason,
          },
          ctx,
        });
        return { invoiceDueDays: input.invoiceDueDays, graceDays: input.graceDays };
      },
    );
  }

  private async tenantRow(tx: Tx, tenantId: string) {
    const [t] = await tx
      .select()
      .from(schema.tenants)
      .where(and(eq(schema.tenants.id, tenantId), isNull(schema.tenants.deletedAt)));
    if (!t) throw new AppProblem("NOT_FOUND");
    return t;
  }

  // ── invoices ───────────────────────────────────────────────────────────────────────────────────

  invoices(p: Principal, q: { status?: InvoiceStatus }, ctx: RequestCtx) {
    return this.db.run(
      { actor: actor(p), action: "platform.invoices.list", data: q, ctx },
      async (tx) =>
        (await listInvoices(tx, { status: q.status, limit: 300 })).map((i) => ({
          ...invoiceView(i),
          companyName: i.companyName,
        })),
    );
  }

  async generate(
    p: Principal,
    tenantId: string,
    input: z.infer<typeof GenerateInvoiceRequest>,
    ctx: RequestCtx,
  ) {
    return plain(() =>
      this.db.run(
        {
          actor: actor(p),
          action: "platform.invoice_drafted",
          targetTenantId: tenantId,
          targetType: "invoice",
          data: input,
          ctx,
        },
        async (tx) => {
          await this.tenantRow(tx, tenantId);
          const inv = await generateDraftInvoice(tx, tenantId, input.year, input.month);
          if (!inv) throw new InvoiceProblem("nothing_to_invoice");
          if (inv.status !== "draft") throw new InvoiceProblem("already_issued");
          return invoiceView(inv);
        },
      ),
    );
  }

  private async invoiceTenant(tx: Tx, invoiceId: string): Promise<InvoiceRow> {
    const inv = await getInvoice(tx, invoiceId);
    if (!inv) throw new AppProblem("NOT_FOUND");
    return inv;
  }

  async setLines(
    p: Principal,
    invoiceId: string,
    input: z.infer<typeof SetInvoiceLinesRequest>,
    ctx: RequestCtx,
  ) {
    return plain(() =>
      this.db.run(
        {
          actor: actor(p),
          action: "platform.invoice_lines_changed",
          targetType: "invoice",
          targetId: invoiceId,
          data: { lines: input.lines },
          ctx,
        },
        async (tx) => {
          const inv = await this.invoiceTenant(tx, invoiceId);
          const manual = input.lines.map((l) => {
            const minor = parseMoney(l.amount, inv.currency);
            if (minor === null)
              throw new AppProblem(
                "VALIDATION_FAILED",
                `"${l.amount}" is not an amount in ${inv.currency}`,
              );
            return { description: l.description, amountMinor: minor };
          });
          return invoiceView(await setManualLines(tx, invoiceId, manual));
        },
      ),
    );
  }

  /** Issue: number + due date, PDF emailed to the owners through the billing provider. */
  async issue(p: Principal, invoiceId: string, ctx: RequestCtx) {
    const now = new Date();
    const { inv, mails, pdf } = await plain(() =>
      this.db.run(
        {
          actor: actor(p),
          action: "platform.invoice_issued",
          targetType: "invoice",
          targetId: invoiceId,
          ctx,
        },
        async (tx) => {
          const inv = await issueInvoice(tx, invoiceId, now);
          const pdf = await this.renderPdf(tx, inv);
          const [t] = await tx
            .select({ name: schema.tenants.name })
            .from(schema.tenants)
            .where(eq(schema.tenants.id, inv.tenantId));
          await this.audit.record(tx, {
            tenantId: inv.tenantId,
            actor: actor(p),
            action: "company.invoice_issued",
            targetType: "invoice",
            targetId: inv.id,
            data: { number: inv.number, totalMinor: inv.totalMinor, currency: inv.currency },
            ctx,
          });
          const due = inv.dueAt?.toISOString().slice(0, 10) ?? "";
          const mails =
            inv.status === "issued"
              ? await queueOwnerMails(
                  tx,
                  inv.tenantId,
                  "invoice_issued",
                  `invoice:${inv.id}`,
                  `${t?.name ?? "Your company"}: invoice ${inv.number}`,
                  `Hello,\n\nAttached is invoice ${inv.number} for ${inv.year}-${String(inv.month).padStart(2, "0")}, due on ${due}.\n\nYou can also see it in Settings → Plan & billing.`,
                )
              : [];
          return { inv, mails, pdf };
        },
      ),
    );
    const delivery = await this.provider.deliver(inv, pdf, mails);
    return { ...invoiceView(inv), emailed: delivery.sent, emailFailed: delivery.failed };
  }

  async recordPayment(p: Principal, invoiceId: string, input: RecordPaymentInput, ctx: RequestCtx) {
    const now = new Date();
    const res = await plain(() =>
      this.db.run(
        {
          actor: actor(p),
          action: "platform.invoice_payment_recorded",
          targetType: "invoice",
          targetId: invoiceId,
          data: { amount: input.amount, method: input.method, reference: input.reference },
          ctx,
        },
        async (tx) => {
          const before = await this.invoiceTenant(tx, invoiceId);
          const minor = parseMoney(input.amount, before.currency);
          if (minor === null || minor <= 0n)
            throw new AppProblem(
              "VALIDATION_FAILED",
              `"${input.amount}" is not an amount in ${before.currency}`,
            );
          const r = await recordInvoicePayment(
            tx,
            {
              invoiceId,
              amountMinor: minor,
              method: input.method,
              reference: input.reference,
              paidOn: input.paidOn,
              note: input.note ?? null,
              recordedBy: p.userId,
            },
            now,
          );
          await this.audit.record(tx, {
            tenantId: before.tenantId,
            actor: actor(p),
            action: "company.invoice_payment_recorded",
            targetType: "invoice",
            targetId: invoiceId,
            data: {
              number: before.number,
              amountMinor: minor.toString(),
              method: input.method,
              reference: input.reference,
            },
            ctx,
          });
          const mails = r.statusChange ? await statusChangeMails(tx, r.statusChange, now) : [];
          return { ...r, mails };
        },
      ),
    );
    this.tenantDb.forgetStatus(res.invoice.tenantId);
    await this.mail.sendAll(res.mails);
    return {
      invoice: invoiceView(res.invoice),
      payment: res.payment,
      statusChange: res.statusChange,
    };
  }

  async void(p: Principal, invoiceId: string, reason: string, ctx: RequestCtx) {
    const res = await plain(() =>
      this.db.run(
        {
          actor: actor(p),
          action: "platform.invoice_voided",
          targetType: "invoice",
          targetId: invoiceId,
          reason,
          ctx,
        },
        async (tx) => {
          const r = await voidInvoice(tx, invoiceId, reason, new Date());
          await this.audit.record(tx, {
            tenantId: r.invoice.tenantId,
            actor: actor(p),
            action: "company.invoice_voided",
            targetType: "invoice",
            targetId: invoiceId,
            data: { number: r.invoice.number, reason },
            ctx,
          });
          const mails = r.statusChange
            ? await statusChangeMails(tx, r.statusChange, new Date())
            : [];
          return { ...r, mails };
        },
      ),
    );
    this.tenantDb.forgetStatus(res.invoice.tenantId);
    await this.mail.sendAll(res.mails);
    return { invoice: invoiceView(res.invoice), statusChange: res.statusChange };
  }

  pdf(p: Principal, invoiceId: string, ctx: RequestCtx) {
    return this.db.run(
      {
        actor: actor(p),
        action: "platform.invoice_pdf",
        targetType: "invoice",
        targetId: invoiceId,
        ctx,
      },
      async (tx) => {
        const inv = await this.invoiceTenant(tx, invoiceId);
        return { invoice: inv, pdf: await this.renderPdf(tx, inv) };
      },
    );
  }

  /** The PDF of any invoice; the platform connection reads the billing details. */
  async renderPdf(tx: Tx, inv: InvoiceRow): Promise<Buffer> {
    const s = await platformBillingSettings(tx);
    const [t] = await tx
      .select({ name: schema.tenants.name })
      .from(schema.tenants)
      .where(eq(schema.tenants.id, inv.tenantId));
    return invoicePdf({
      from: { name: s.fromName, address: s.fromAddress },
      company: { name: t?.name ?? "" },
      number: inv.number,
      status: inv.status,
      period: `${inv.year}-${String(inv.month).padStart(2, "0")}`,
      currency: inv.currency,
      issuedAt: inv.issuedAt,
      dueAt: inv.dueAt,
      lines: inv.lines,
      totalMinor: inv.totalMinor,
      paidMinor: inv.paidMinor,
      paymentInstructions: s.paymentInstructions,
      footer: s.invoiceFooter,
    });
  }

  // ── platform settings ──────────────────────────────────────────────────────────────────────────

  settings(p: Principal, ctx: RequestCtx) {
    return this.db.run({ actor: actor(p), action: "platform.settings.view", ctx }, (tx) =>
      platformBillingSettings(tx),
    );
  }

  saveSettings(p: Principal, input: PlatformBillingSettingsInput, ctx: RequestCtx) {
    return this.db.run(
      { actor: actor(p), action: "platform.settings_changed", data: { billing: input }, ctx },
      async (tx) => {
        await tx
          .insert(schema.platformSettings)
          .values({ key: "billing", value: input })
          .onConflictDoUpdate({ target: schema.platformSettings.key, set: { value: input } });
        return platformBillingSettings(tx);
      },
    );
  }
}
