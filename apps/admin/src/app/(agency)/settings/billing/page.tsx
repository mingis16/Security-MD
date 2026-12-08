"use client";

import { type CompanyBillingState, PLAN_FEATURES } from "@guardops/shared";
import { CircleCheck, CircleMinus, CreditCard, Download } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { FormError } from "@/components/ui/form-error";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusChip } from "@/components/ui/status-chip";
import { api, downloadFile, errorText } from "@/lib/api";
import { hundredths, type Invoice } from "@/lib/billing";
import { showMoney } from "@/lib/money";
import { useSession } from "@/lib/session";

interface Overview {
  state: CompanyBillingState;
  currency: string;
  pricePerGuardMinor: string | null;
  terms: { invoiceDueDays: number; graceDays: number };
  usage: {
    month: string;
    daysMeasured: number;
    daysInMonth: number;
    billableGuardDays: number;
    averageHundredths: number;
    latest: { date: string; activeGuards: number; guardAccounts: number } | null;
  };
  invoices: Invoice[];
  paymentInstructions: string;
  onlinePayment: boolean;
}

/** Settings → Plan & billing (owners and admins): plan, this month's usage, invoices, how to pay. */
export default function BillingSettingsPage() {
  const t = useTranslations("billing");
  const tc = useTranslations("common");
  const tf = useTranslations("console.features");
  const format = useFormatter();
  const { session } = useSession();
  const locale = session?.company.locale ?? "en";
  const [o, setO] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<Overview>("/v1/billing")
      .then(setO)
      .catch((err) => setError(errorText(err, tc("error"), tc("offline"))));
  }, [tc]);

  if (!o)
    return (
      <>
        <PageHeader title={t("title")} description={t("body")} />
        <FormError message={error} />
        {error ? null : <Skeleton className="h-64 w-full" />}
      </>
    );

  const plan = o.state.plan;
  const now = Date.now();
  const date = (iso: string) => format.dateTime(new Date(iso), { dateStyle: "medium" });

  return (
    <>
      <PageHeader title={t("title")} description={t("body")} />
      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>{t("yourPlan")}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <p className="text-2xl font-bold">{plan.name}</p>
            <p className="text-muted-foreground">
              {plan.isTrial
                ? o.state.trialEndsAt
                  ? t("trialUntil", { date: date(o.state.trialEndsAt) })
                  : t("trial")
                : o.pricePerGuardMinor
                  ? t("pricePerGuard", {
                      price: showMoney(o.pricePerGuardMinor, o.currency, locale),
                    })
                  : t("priceOnInvoice")}
            </p>
            <p className="text-sm">
              {plan.limits.maxGuards === null
                ? t("noGuardLimit")
                : t("guardLimit", { n: plan.limits.maxGuards })}
              {" · "}
              {t("messages", { n: plan.limits.messageQuotaMonthly })}
              {" · "}
              {t("photos", { n: plan.limits.photoRetentionDaysMax })}
            </p>
            <ul className="grid gap-1 text-sm sm:grid-cols-2">
              {PLAN_FEATURES.filter((k) => k !== "faceMatch").map((k) => (
                <li key={k} className="flex items-center gap-2 [&_svg]:size-4">
                  {plan.features[k] ? (
                    <CircleCheck className="text-status-ok-fg" aria-hidden />
                  ) : (
                    <CircleMinus className="text-muted-foreground" aria-hidden />
                  )}
                  <span className={plan.features[k] ? "" : "text-muted-foreground"}>
                    {tf(k)}
                    <span className="sr-only">
                      {" "}
                      ({plan.features[k] ? t("included") : t("notIncluded")})
                    </span>
                  </span>
                </li>
              ))}
            </ul>
            <p className="text-sm text-muted-foreground">{t("changePlan")}</p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>{t("thisMonth")}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-2">
            <p className="text-4xl font-bold tabular-nums">
              {hundredths(o.usage.averageHundredths)}
            </p>
            <p className="text-muted-foreground">
              {t("averageGuards", { days: o.usage.daysMeasured, total: o.usage.daysInMonth })}
            </p>
            <p className="text-sm text-muted-foreground">{t("howBilled")}</p>
          </CardContent>
        </Card>

        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>{t("invoices")}</CardTitle>
          </CardHeader>
          <CardContent>
            {o.invoices.length === 0 ? (
              <EmptyState icon={CreditCard} title={t("noInvoices")} body={t("noInvoicesBody")} />
            ) : (
              <ul className="divide-y">
                {o.invoices.map((i) => {
                  const late =
                    i.status === "issued" && i.dueAt !== null && new Date(i.dueAt).getTime() < now;
                  return (
                    <li key={i.id} className="flex flex-wrap items-center gap-3 py-3">
                      <StatusChip
                        size="sm"
                        status={
                          i.status === "paid"
                            ? "ok"
                            : late
                              ? "danger"
                              : i.status === "issued"
                                ? "warn"
                                : "idle"
                        }
                        label={late ? t("overdue") : t(`status.${i.status}`)}
                      />
                      <span className="font-semibold">{i.number}</span>
                      <span className="text-muted-foreground">{i.period}</span>
                      {i.status === "issued" && i.dueAt ? (
                        <span className="text-muted-foreground">
                          {t("dueOn", { date: date(i.dueAt) })}
                        </span>
                      ) : null}
                      <span className="ml-auto font-medium tabular-nums">
                        {showMoney(i.totalMinor, i.currency, locale)}
                      </span>
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={Download}
                        onClick={() =>
                          void downloadFile(
                            `/v1/billing/invoices/${i.id}/pdf`,
                            `${i.number ?? "invoice"}.pdf`,
                          ).catch((e) => setError(errorText(e, tc("error"), tc("offline"))))
                        }
                      >
                        {t("pdf")}
                      </Button>
                    </li>
                  );
                })}
              </ul>
            )}
            <FormError message={error} />
          </CardContent>
        </Card>

        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>{t("howToPay")}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-2 text-sm">
            <p className="whitespace-pre-line">{o.paymentInstructions || t("noInstructions")}</p>
            <p className="text-muted-foreground">
              {t("terms", { due: o.terms.invoiceDueDays, grace: o.terms.graceDays })}
            </p>
            {!o.onlinePayment ? (
              <p className="text-muted-foreground">{t("noOnlinePayment")}</p>
            ) : null}
          </CardContent>
        </Card>
      </div>
    </>
  );
}
