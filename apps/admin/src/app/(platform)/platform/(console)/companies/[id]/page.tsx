"use client";

import { type EffectivePlan, PLAN_FEATURES, type UiStatus } from "@guardops/shared";
import { ArrowLeft, Eye, FilePlus2, Save } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useFormatter, useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { InvoicePanel } from "@/components/platform/invoice-panel";
import { usePlatform } from "@/components/platform/platform-frame";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/field";
import { FormError, FormSuccess } from "@/components/ui/form-error";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusChip } from "@/components/ui/status-chip";
import { api, errorText } from "@/lib/api";
import {
  bytesText,
  hundredths,
  INVOICE_UI,
  type Invoice,
  type MonthUsage,
  type Payment,
  type Plan,
  previousMonth,
} from "@/lib/billing";
import { showMoney } from "@/lib/money";

interface Detail {
  company: {
    id: string;
    name: string;
    status: "trial" | "active" | "past_due" | "suspended" | "archived";
    suspendedFor: "manual" | "nonpayment" | null;
    statusReason: string | null;
    currency: string;
    timezone: string;
    trialEndsAt: string | null;
    planCode: string;
    overrides: {
      features: Partial<EffectivePlan["features"]>;
      limits: Partial<EffectivePlan["limits"]>;
    };
    invoiceDueDays: number;
    graceDays: number;
    messageQuotaMonthly: number;
  };
  plan: EffectivePlan | null;
  planPrice: string | null;
  usage: { thisMonth: MonthUsage; lastMonth: MonthUsage };
  invoices: Invoice[];
  payments: Payment[];
  statusHistory: {
    at: string;
    by: string;
    from?: Detail["company"]["status"];
    to?: Detail["company"]["status"];
    reason?: string;
  }[];
  supportSessions: {
    id: string;
    by: string;
    reason: string;
    startedAt: string;
    expiresAt: string;
    endedAt: string | null;
    endedBy: string | null;
  }[];
}

const STATUS_UI: Record<Detail["company"]["status"], UiStatus> = {
  trial: "warn",
  active: "ok",
  past_due: "warn",
  suspended: "danger",
  archived: "idle",
};

type Tri = "plan" | "on" | "off";

/** Platform console → one company's billing: plan, exceptions, terms, usage, invoices, support view. */
export default function CompanyBillingPage() {
  const t = useTranslations();
  const format = useFormatter();
  const { id } = useParams<{ id: string }>();
  const { can } = usePlatform();
  const canWrite = can("platform.billing.write");
  const [d, setD] = useState<Detail | null>(null);
  const [plans, setPlans] = useState<Plan[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [planCode, setPlanCode] = useState("");
  const [terms, setTerms] = useState({ invoiceDueDays: 14, graceDays: 7 });
  const [limits, setLimits] = useState({
    maxGuards: "",
    messageQuotaMonthly: "",
    photoRetentionDaysMax: "",
  });
  const [features, setFeatures] = useState<Record<string, Tri>>({});
  const prev = previousMonth();
  const [draftMonth, setDraftMonth] = useState(
    `${prev.year}-${String(prev.month).padStart(2, "0")}`,
  );

  const load = useCallback(async () => {
    try {
      const [detail, all] = await Promise.all([
        api<Detail>(`/v1/platform/tenants/${id}/billing`),
        api<Plan[]>("/v1/platform/plans"),
      ]);
      setD(detail);
      setPlans(all);
      setPlanCode(detail.company.planCode);
      setTerms({
        invoiceDueDays: detail.company.invoiceDueDays,
        graceDays: detail.company.graceDays,
      });
      const l = detail.company.overrides.limits ?? {};
      setLimits({
        maxGuards:
          l.maxGuards === undefined ? "" : l.maxGuards === null ? "0" : String(l.maxGuards),
        messageQuotaMonthly:
          l.messageQuotaMonthly === undefined ? "" : String(l.messageQuotaMonthly),
        photoRetentionDaysMax:
          l.photoRetentionDaysMax === undefined ? "" : String(l.photoRetentionDaysMax),
      });
      const f = detail.company.overrides.features ?? {};
      setFeatures(
        Object.fromEntries(
          PLAN_FEATURES.map((k) => [k, f[k] === undefined ? "plan" : f[k] ? "on" : "off"]),
        ),
      );
    } catch (err) {
      setError(errorText(err, t("common.error"), t("common.offline")));
    }
  }, [id, t]);

  useEffect(() => {
    void load();
  }, [load]);

  async function post(path: string, body: object, done: string) {
    setError(null);
    setMessage(null);
    try {
      const r = await api(path, { method: "POST", body });
      setMessage(done);
      await load();
      return r;
    } catch (err) {
      setError(errorText(err, t("common.error"), t("common.offline")));
      return null;
    }
  }

  const askReason = () => {
    const r = window.prompt(t("platform.reason"));
    return r && r.trim().length >= 3 ? r.trim() : null;
  };

  if (!d) {
    return (
      <div className="flex flex-col gap-3" aria-busy>
        <FormError message={error} />
        <Skeleton className="h-9 w-64" />
        <Skeleton className="h-40 w-full" />
      </div>
    );
  }

  const c = d.company;
  const cur = c.currency;
  const statusLabel =
    c.status === "suspended" && c.suspendedFor === "nonpayment"
      ? t("console.unpaidPause")
      : t(`platform.status.${c.status}`);

  function overridesBody() {
    const lim: Record<string, number | null> = {};
    if (limits.maxGuards.trim() !== "")
      lim.maxGuards = Number(limits.maxGuards) === 0 ? null : Number(limits.maxGuards);
    if (limits.messageQuotaMonthly.trim() !== "")
      lim.messageQuotaMonthly = Number(limits.messageQuotaMonthly);
    if (limits.photoRetentionDaysMax.trim() !== "")
      lim.photoRetentionDaysMax = Number(limits.photoRetentionDaysMax);
    const feat: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(features)) if (v !== "plan") feat[k] = v === "on";
    return { features: feat, limits: lim };
  }

  return (
    <>
      <Link
        href="/platform"
        className="mb-3 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground [&_svg]:size-4"
      >
        <ArrowLeft aria-hidden />
        {t("platform.companies")}
      </Link>
      <PageHeader
        title={c.name}
        description={`${cur} · ${c.timezone}`}
        action={
          can("platform.impersonate") && c.status !== "archived" ? (
            <Button
              variant="secondary"
              icon={Eye}
              onClick={async () => {
                const reason = window.prompt(t("console.supportReason"));
                if (!reason || reason.trim().length < 10)
                  return reason !== null && setError(t("console.supportReasonShort"));
                const r = (await post(
                  `/v1/platform/tenants/${c.id}/support-view`,
                  { reason, minutes: 30 },
                  t("console.supportStarted"),
                )) as { url: string } | null;
                if (r) window.open(r.url, "_blank", "noopener");
              }}
            >
              {t("console.viewAsCompany")}
            </Button>
          ) : null
        }
      />
      <div className="mb-4 flex flex-col gap-3">
        <FormSuccess message={message} />
        <FormError message={error} />
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>{t("console.planAndStatus")}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center gap-2">
              <StatusChip status={STATUS_UI[c.status]} label={statusLabel} />
              {c.statusReason ? (
                <span className="text-sm text-muted-foreground">{c.statusReason}</span>
              ) : null}
            </div>
            <dl className="grid grid-cols-2 gap-2 text-sm">
              <dt className="text-muted-foreground">{t("console.plan")}</dt>
              <dd className="font-medium">{d.plan?.name ?? c.planCode}</dd>
              <dt className="text-muted-foreground">{t("console.pricePerGuard")}</dt>
              <dd className="font-medium">
                {d.planPrice
                  ? showMoney(d.planPrice, cur, "en")
                  : t("console.noPrice", { currency: cur })}
              </dd>
              {c.trialEndsAt ? (
                <>
                  <dt className="text-muted-foreground">{t("console.trialEnds")}</dt>
                  <dd className="font-medium">
                    {format.dateTime(new Date(c.trialEndsAt), { dateStyle: "medium" })}
                  </dd>
                </>
              ) : null}
              <dt className="text-muted-foreground">{t("console.guardLimit")}</dt>
              <dd className="font-medium">{d.plan?.limits.maxGuards ?? t("console.noLimit")}</dd>
              <dt className="text-muted-foreground">{t("platform.quota")}</dt>
              <dd className="font-medium">{format.number(c.messageQuotaMonthly)}</dd>
            </dl>
            {canWrite ? (
              <div className="flex flex-wrap items-end gap-2">
                <Field label={t("console.changePlan")}>
                  {({ inputId }) => (
                    <select
                      id={inputId}
                      value={planCode}
                      onChange={(e) => setPlanCode(e.target.value)}
                      className="h-11 rounded-md border border-input bg-card px-3"
                    >
                      {plans
                        .filter((p) => !p.archivedAt || p.code === c.planCode)
                        .map((p) => (
                          <option key={p.code} value={p.code}>
                            {p.name}
                          </option>
                        ))}
                    </select>
                  )}
                </Field>
                <Button
                  icon={Save}
                  disabled={planCode === c.planCode}
                  onClick={() => {
                    const reason = askReason();
                    if (reason)
                      void post(
                        `/v1/platform/tenants/${c.id}/plan`,
                        { planCode, reason },
                        t("console.planChanged"),
                      );
                  }}
                >
                  {t("console.movePlan")}
                </Button>
              </div>
            ) : null}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>{t("console.terms")}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <p className="text-sm text-muted-foreground">{t("console.termsBody")}</p>
            <div className="flex flex-wrap items-end gap-3">
              <Field label={t("console.dueDays")}>
                {({ inputId }) => (
                  <Input
                    id={inputId}
                    type="number"
                    min={1}
                    max={120}
                    disabled={!canWrite}
                    value={terms.invoiceDueDays}
                    onChange={(e) => setTerms({ ...terms, invoiceDueDays: Number(e.target.value) })}
                    className="w-24 text-right"
                  />
                )}
              </Field>
              <Field label={t("console.graceDays")}>
                {({ inputId }) => (
                  <Input
                    id={inputId}
                    type="number"
                    min={0}
                    max={120}
                    disabled={!canWrite}
                    value={terms.graceDays}
                    onChange={(e) => setTerms({ ...terms, graceDays: Number(e.target.value) })}
                    className="w-24 text-right"
                  />
                )}
              </Field>
              {canWrite ? (
                <Button
                  variant="secondary"
                  icon={Save}
                  onClick={() => {
                    const reason = askReason();
                    if (reason)
                      void post(
                        `/v1/platform/tenants/${c.id}/billing-terms`,
                        { ...terms, reason },
                        t("console.saved"),
                      );
                  }}
                >
                  {t("common.save")}
                </Button>
              ) : null}
            </div>
          </CardContent>
        </Card>

        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>{t("console.exceptions")}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <p className="text-sm text-muted-foreground">{t("console.exceptionsBody")}</p>
            <div className="grid gap-3 sm:grid-cols-3">
              {(["maxGuards", "messageQuotaMonthly", "photoRetentionDaysMax"] as const).map((k) => (
                <Field key={k} label={t(`console.limits.${k}`)} hint={t("console.blankUsesPlan")}>
                  {({ inputId }) => (
                    <Input
                      id={inputId}
                      type="number"
                      min={0}
                      disabled={!canWrite}
                      value={limits[k]}
                      onChange={(e) => setLimits({ ...limits, [k]: e.target.value })}
                      className="text-right"
                    />
                  )}
                </Field>
              ))}
            </div>
            <div className="grid gap-3 sm:grid-cols-3">
              {PLAN_FEATURES.map((k) => (
                <Field key={k} label={t(`console.features.${k}`)}>
                  {({ inputId }) => (
                    <select
                      id={inputId}
                      disabled={!canWrite}
                      value={features[k] ?? "plan"}
                      onChange={(e) => setFeatures({ ...features, [k]: e.target.value as Tri })}
                      className="h-11 rounded-md border border-input bg-card px-3"
                    >
                      <option value="plan">
                        {t("console.asPlan", {
                          value: d.plan?.features[k]
                            ? t("console.included")
                            : t("console.notIncluded"),
                        })}
                      </option>
                      <option value="on">{t("console.included")}</option>
                      <option value="off">{t("console.notIncluded")}</option>
                    </select>
                  )}
                </Field>
              ))}
            </div>
            {canWrite ? (
              <div>
                <Button
                  variant="secondary"
                  icon={Save}
                  onClick={() => {
                    const reason = askReason();
                    if (reason)
                      void post(
                        `/v1/platform/tenants/${c.id}/plan-overrides`,
                        { overrides: overridesBody(), reason },
                        t("console.saved"),
                      );
                  }}
                >
                  {t("console.saveExceptions")}
                </Button>
              </div>
            ) : null}
          </CardContent>
        </Card>

        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>{t("console.usage")}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <div className="grid gap-3 sm:grid-cols-2">
              {(
                [
                  ["thisMonth", d.usage.thisMonth],
                  ["lastMonth", d.usage.lastMonth],
                ] as const
              ).map(([k, u]) => (
                <div key={k} className="rounded-md border p-3">
                  <p className="text-sm text-muted-foreground">{t(`console.${k}`)}</p>
                  <p className="text-2xl font-bold tabular-nums">
                    {hundredths(u.averageHundredths)}
                  </p>
                  <p className="text-sm text-muted-foreground">
                    {t("console.averageGuards", {
                      days: u.days.length,
                      total: u.daysInMonth,
                      guardDays: u.billableGuardDays,
                    })}
                  </p>
                </div>
              ))}
            </div>
            {d.usage.thisMonth.days.length ? (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="border-b text-left">
                    <tr>
                      <th className="py-2 pr-3 font-semibold">{t("console.day")}</th>
                      <th className="py-2 pr-3 text-right font-semibold">
                        {t("console.activeGuards")}
                      </th>
                      <th className="py-2 pr-3 text-right font-semibold">{t("platform.guards")}</th>
                      <th className="py-2 pr-3 text-right font-semibold">{t("console.sites")}</th>
                      <th className="py-2 pr-3 text-right font-semibold">
                        {t("console.messages")}
                      </th>
                      <th className="py-2 text-right font-semibold">{t("console.storage")}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {[...d.usage.thisMonth.days].reverse().map((u) => (
                      <tr key={u.date} className={u.billable ? "" : "text-muted-foreground"}>
                        <td className="py-2 pr-3">{u.date}</td>
                        <td className="py-2 pr-3 text-right tabular-nums">{u.activeGuards}</td>
                        <td className="py-2 pr-3 text-right tabular-nums">{u.guardAccounts}</td>
                        <td className="py-2 pr-3 text-right tabular-nums">{u.sites}</td>
                        <td className="py-2 pr-3 text-right tabular-nums">{u.messages}</td>
                        <td className="py-2 text-right tabular-nums">
                          {bytesText(u.storageBytes)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">{t("console.noUsageYet")}</p>
            )}
          </CardContent>
        </Card>

        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>{t("console.nav.invoices")}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            {canWrite ? (
              <div className="flex flex-wrap items-end gap-2">
                <Field label={t("console.month")}>
                  {({ inputId }) => (
                    <Input
                      id={inputId}
                      type="month"
                      value={draftMonth}
                      onChange={(e) => setDraftMonth(e.target.value)}
                    />
                  )}
                </Field>
                <Button
                  variant="secondary"
                  icon={FilePlus2}
                  onClick={async () => {
                    const [y, m] = draftMonth.split("-").map(Number);
                    const r = (await post(
                      `/v1/platform/tenants/${c.id}/invoices`,
                      { year: y, month: m },
                      t("console.draftMade"),
                    )) as Invoice | null;
                    if (r) setOpen(r.id);
                  }}
                >
                  {t("console.makeDraft")}
                </Button>
              </div>
            ) : null}
            {d.invoices.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t("console.noInvoices")}</p>
            ) : (
              <ul className="divide-y rounded-md border">
                {d.invoices.map((i) => (
                  <li key={i.id} className="p-3">
                    <button
                      type="button"
                      className="flex w-full flex-wrap items-center gap-3 text-left"
                      aria-expanded={open === i.id}
                      onClick={() => setOpen(open === i.id ? null : i.id)}
                    >
                      <StatusChip
                        size="sm"
                        status={INVOICE_UI[i.status]}
                        label={t(`console.invoiceStatus.${i.status}`)}
                      />
                      <span className="font-medium">{i.number ?? t("console.draftNoNumber")}</span>
                      <span className="text-muted-foreground">{i.period}</span>
                      <span className="ml-auto tabular-nums">
                        {showMoney(i.totalMinor, i.currency, "en")}
                      </span>
                    </button>
                    {open === i.id ? (
                      <div className="mt-3">
                        <InvoicePanel
                          invoice={i}
                          canWrite={canWrite}
                          onChanged={() => {
                            setMessage(t("console.saved"));
                            void load();
                          }}
                        />
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>{t("console.statusHistory")}</CardTitle>
          </CardHeader>
          <CardContent>
            {d.statusHistory.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t("console.noHistory")}</p>
            ) : (
              <ul className="flex flex-col gap-2 text-sm">
                {d.statusHistory.map((h, i) => (
                  <li key={i}>
                    <span className="font-medium">
                      {h.from ? t(`platform.status.${h.from}`) : "—"} →{" "}
                      {h.to ? t(`platform.status.${h.to}`) : "—"}
                    </span>{" "}
                    <span className="text-muted-foreground">
                      {format.dateTime(new Date(h.at), { dateStyle: "medium", timeStyle: "short" })}
                      {h.reason ? ` · ${h.reason}` : ""}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>{t("console.supportSessions")}</CardTitle>
          </CardHeader>
          <CardContent>
            {d.supportSessions.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t("console.noSupportSessions")}</p>
            ) : (
              <ul className="flex flex-col gap-2 text-sm">
                {d.supportSessions.map((s) => (
                  <li key={s.id}>
                    <span className="font-medium">{s.by}</span>{" "}
                    <span className="text-muted-foreground">
                      {format.dateTime(new Date(s.startedAt), {
                        dateStyle: "medium",
                        timeStyle: "short",
                      })}{" "}
                      · {s.reason}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>
    </>
  );
}
