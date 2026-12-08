import { Injectable } from "@nestjs/common";
import {
  companyBillingState,
  getInvoice,
  invoicePdf,
  listInvoices,
  loadPlan,
  monthUsage,
  type PlatformBillingSettings,
  platformBillingSettings,
  schema,
} from "@guardops/db";
import { localDateOf } from "@guardops/shared";
import { eq } from "drizzle-orm";
import type { TenantPrincipal } from "../auth/principal.js";
import { AppProblem } from "../common/problem.filter.js";
import { PlatformDb } from "../platform/platform-db.service.js";
import { TenantDb } from "../tenancy/tenant-db.service.js";
import { BillingProvider } from "./billing-provider.js";
import { invoiceView } from "./platform-billing.service.js";

const SETTINGS_TTL_MS = 5 * 60_000;

/**
 * Settings → Plan & billing for a company (owner/admin, `billing.read`): plan, usage this month,
 * invoices with PDFs, due/grace days and how to pay. Read-only — only the platform changes billing.
 */
@Injectable()
export class BillingService {
  private settingsCache: { value: PlatformBillingSettings; at: number } | null = null;

  constructor(
    private readonly tenantDb: TenantDb,
    private readonly platformDb: PlatformDb,
    private readonly provider: BillingProvider,
  ) {}

  /**
   * The platform's billing details (payment instructions) live outside any company. Read through
   * PlatformDb (audited) and cached a few minutes, so a busy billing page does not flood the log.
   */
  private async platformSettings(): Promise<PlatformBillingSettings> {
    if (this.settingsCache && Date.now() - this.settingsCache.at < SETTINGS_TTL_MS)
      return this.settingsCache.value;
    const value = await this.platformDb.run(
      {
        actor: { type: "system", id: null, name: "api" },
        action: "platform.billing_settings_read",
        data: { note: "payment instructions for company billing pages (cached 5 min)" },
      },
      (tx) => platformBillingSettings(tx),
    );
    this.settingsCache = { value, at: Date.now() };
    return value;
  }

  async overview(p: TenantPrincipal) {
    const now = new Date();
    const data = await this.tenantDb.run(p.tenantId, async (tx) => {
      const [t] = await tx.select().from(schema.tenants).where(eq(schema.tenants.id, p.tenantId));
      if (!t) throw new AppProblem("NOT_FOUND");
      const state = await companyBillingState(tx, p.tenantId, now);
      const plan = await loadPlan(tx, t.planCode);
      const today = localDateOf(now, t.timezone);
      const usage = await monthUsage(
        tx,
        p.tenantId,
        Number(today.slice(0, 4)),
        Number(today.slice(5, 7)),
      );
      const invoices = (await listInvoices(tx, { tenantId: p.tenantId }))
        .filter((i) => i.status !== "draft") // drafts are the platform's work in progress
        .map(invoiceView);
      return {
        state,
        currency: t.currency,
        pricePerGuardMinor: plan?.prices[t.currency] ?? null,
        terms: { invoiceDueDays: t.invoiceDueDays, graceDays: t.graceDays },
        usage: {
          month: today.slice(0, 7),
          daysMeasured: usage.days.length,
          daysInMonth: usage.daysInMonth,
          billableGuardDays: usage.billableGuardDays,
          averageHundredths: usage.averageHundredths,
          latest: usage.days.at(-1) ?? null,
        },
        invoices,
      };
    });
    const s = await this.platformSettings();
    return {
      ...data,
      paymentInstructions: s.paymentInstructions,
      onlinePayment: this.provider.kind !== "manual", // STUB: always false for now
    };
  }

  async pdf(p: TenantPrincipal, invoiceId: string) {
    const r = await this.tenantDb.run(p.tenantId, async (tx) => {
      const inv = await getInvoice(tx, invoiceId);
      if (!inv || inv.status === "draft") throw new AppProblem("NOT_FOUND");
      const [t] = await tx
        .select({ name: schema.tenants.name })
        .from(schema.tenants)
        .where(eq(schema.tenants.id, p.tenantId));
      return { inv, company: t?.name ?? "" };
    });
    const s = await this.platformSettings();
    const pdf = await invoicePdf({
      from: { name: s.fromName, address: s.fromAddress },
      company: { name: r.company },
      number: r.inv.number,
      status: r.inv.status,
      period: `${r.inv.year}-${String(r.inv.month).padStart(2, "0")}`,
      currency: r.inv.currency,
      issuedAt: r.inv.issuedAt,
      dueAt: r.inv.dueAt,
      lines: r.inv.lines,
      totalMinor: r.inv.totalMinor,
      paidMinor: r.inv.paidMinor,
      paymentInstructions: s.paymentInstructions,
      footer: s.invoiceFooter,
    });
    return { pdf, filename: `${r.inv.number ?? "invoice"}.pdf` };
  }
}
