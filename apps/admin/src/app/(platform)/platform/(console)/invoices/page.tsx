"use client";

import { ReceiptText } from "lucide-react";
import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { InvoicePanel } from "@/components/platform/invoice-panel";
import { usePlatform } from "@/components/platform/platform-frame";
import { Card } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { FormError } from "@/components/ui/form-error";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusChip } from "@/components/ui/status-chip";
import { api, errorText } from "@/lib/api";
import { INVOICE_UI, type Invoice, type InvoiceStatus } from "@/lib/billing";
import { showMoney } from "@/lib/money";
import { cn } from "@/lib/utils";

const FILTERS: (InvoiceStatus | "all")[] = ["issued", "draft", "paid", "void", "all"];

/** Platform console → Invoices: every company's invoices, unpaid first by default. */
export default function PlatformInvoicesPage() {
  const t = useTranslations();
  const format = useFormatter();
  const { can } = usePlatform();
  const [filter, setFilter] = useState<InvoiceStatus | "all">("issued");
  const [rows, setRows] = useState<Invoice[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setRows(
        await api<Invoice[]>(`/v1/platform/invoices${filter === "all" ? "" : `?status=${filter}`}`),
      );
    } catch (err) {
      setError(errorText(err, t("common.error"), t("common.offline")));
    }
  }, [filter, t]);

  useEffect(() => {
    setRows(null);
    void load();
  }, [load]);

  const now = Date.now();

  return (
    <>
      <PageHeader title={t("console.nav.invoices")} description={t("console.invoicesBody")} />
      <div role="tablist" aria-label={t("console.filter")} className="mb-4 flex flex-wrap gap-2">
        {FILTERS.map((f) => (
          <button
            key={f}
            type="button"
            role="tab"
            aria-selected={filter === f}
            onClick={() => setFilter(f)}
            className={cn(
              "h-9 rounded-full border px-4 text-sm font-medium",
              filter === f ? "border-primary bg-primary text-primary-foreground" : "bg-card",
            )}
          >
            {f === "all" ? t("console.all") : t(`console.invoiceStatus.${f}`)}
          </button>
        ))}
      </div>
      <FormError message={error} />
      {!rows ? (
        <div className="flex flex-col gap-2">
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
        </div>
      ) : rows.length === 0 ? (
        <EmptyState
          icon={ReceiptText}
          title={t("console.noInvoices")}
          body={t("console.invoicesBody")}
        />
      ) : (
        <Card>
          <ul className="divide-y">
            {rows.map((i) => {
              const late = i.status === "issued" && i.dueAt && new Date(i.dueAt).getTime() < now;
              return (
                <li key={i.id} className="p-4">
                  <div className="flex flex-wrap items-center gap-3">
                    <StatusChip
                      size="sm"
                      status={late ? "danger" : INVOICE_UI[i.status]}
                      label={late ? t("console.overdue") : t(`console.invoiceStatus.${i.status}`)}
                    />
                    <button
                      type="button"
                      className="font-semibold text-primary underline-offset-2 hover:underline"
                      aria-expanded={open === i.id}
                      onClick={() => setOpen(open === i.id ? null : i.id)}
                    >
                      {i.number ?? t("console.draftNoNumber")}
                    </button>
                    <Link href={`/platform/companies/${i.tenantId}`} className="hover:underline">
                      {i.companyName}
                    </Link>
                    <span className="text-muted-foreground">{i.period}</span>
                    {i.dueAt ? (
                      <span className="text-muted-foreground">
                        {t("console.dueOn", {
                          date: format.dateTime(new Date(i.dueAt), { dateStyle: "medium" }),
                        })}
                      </span>
                    ) : null}
                    <span className="ml-auto font-medium tabular-nums">
                      {showMoney(i.totalMinor, i.currency, "en")}
                    </span>
                  </div>
                  {open === i.id ? (
                    <div className="mt-4">
                      <InvoicePanel
                        invoice={i}
                        canWrite={can("platform.billing.write")}
                        onChanged={() => void load()}
                      />
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </Card>
      )}
    </>
  );
}
