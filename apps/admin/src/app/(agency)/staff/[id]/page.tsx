"use client";

import { localDateOf, STAFF_LANGUAGES } from "@guardops/shared";
import {
  ArrowLeft,
  Fingerprint,
  Power,
  PowerOff,
  Save,
  Smartphone,
  Trash2,
  Wallet,
} from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useFormatter, useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { ReferencePhoto } from "@/components/checking/reference-photo";
import {
  type AllowanceDraft,
  type AllowanceShown,
  AllowancesEditor,
  AllowancesLine,
  draftsFrom,
  draftsToInput,
} from "@/components/staff/allowances-editor";
import { ClockIns } from "@/components/staff/clock-ins";
import { PrivacyCard } from "@/components/staff/privacy-card";
import { SendAppCard } from "@/components/staff/send-app-card";
import { WagePreview } from "@/components/staff/wage-preview";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/field";
import { FormError, FormSuccess } from "@/components/ui/form-error";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusChip } from "@/components/ui/status-chip";
import { api, ApiError, errorText } from "@/lib/api";
import { showMoney } from "@/lib/money";
import { useSession } from "@/lib/session";

interface Guard {
  id: string;
  fullName: string;
  badgeNumber: string;
  phone: string | null;
  status: "active" | "disabled";
  preferredLanguage: (typeof STAFF_LANGUAGES)[number];
  homeSiteId: string | null;
  homeSiteName: string | null;
  employmentStart: string | null;
  employmentEnd: string | null;
  lastLoginAt: string | null;
  device: {
    model: string | null;
    platform: string;
    boundAt: string;
    lastSeenAt: string | null;
  } | null;
}

interface Pay {
  currency: string;
  payPeriodStart: string;
  rules: { dailyRateMethod: string; fixedDays: number };
  scheduledWorkDays: number;
  current: { amountMinor: string; effectiveFrom: string; allowances?: AllowanceShown[] } | null;
  upcoming: { amountMinor: string; effectiveFrom: string; allowances?: AllowanceShown[] } | null;
  dailyWage: {
    amountMinor: string | null;
    divisor?: number;
    estimate?: boolean;
    reason?: string;
  } | null;
  history: {
    id: string;
    amountMinor: string;
    effectiveFrom: string;
    allowances?: AllowanceShown[];
    reason: string | null;
    source: "manual" | "import";
    createdAt: string;
    createdBy: string | null;
  }[];
}

function Details({
  guard,
  sites,
  onSaved,
}: {
  guard: Guard;
  sites: { id: string; name: string }[];
  onSaved: () => void;
}) {
  const t = useTranslations("staff");
  const tc = useTranslations("common");
  const tq = useTranslations("staff.quickAdd");
  const { can } = useSession();
  const writable = can("staff.write");
  const [d, setD] = useState({
    fullName: guard.fullName,
    badgeNumber: guard.badgeNumber,
    phone: guard.phone ?? "",
    homeSiteId: guard.homeSiteId ?? "",
    preferredLanguage: guard.preferredLanguage,
    employmentStart: guard.employmentStart ?? "",
    employmentEnd: guard.employmentEnd ?? "",
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [fe, setFe] = useState<Record<string, string>>({});
  const set = (k: keyof typeof d) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setD({ ...d, [k]: e.target.value });

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setMessage(null);
    setFe({});
    try {
      await api(`/v1/staff/${guard.id}`, { method: "PUT", body: d });
      setMessage(tc("saved"));
      onSaved();
    } catch (err) {
      if (err instanceof ApiError) setFe(err.fieldErrors);
      setError(errorText(err, tc("error"), tc("offline")));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardContent className="pt-6">
        <form onSubmit={save} className="flex flex-col gap-4" noValidate>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t("name")} error={fe.fullName}>
              {({ inputId }) => (
                <Input
                  id={inputId}
                  disabled={!writable}
                  value={d.fullName}
                  onChange={set("fullName")}
                />
              )}
            </Field>
            <Field label={t("badge")} error={fe.badgeNumber}>
              {({ inputId }) => (
                <Input
                  id={inputId}
                  disabled={!writable}
                  value={d.badgeNumber}
                  onChange={set("badgeNumber")}
                />
              )}
            </Field>
            <Field label={t("phone")} error={fe.phone}>
              {({ inputId }) => (
                <Input
                  id={inputId}
                  type="tel"
                  disabled={!writable}
                  value={d.phone}
                  onChange={set("phone")}
                />
              )}
            </Field>
            <Field label={t("homeSite")} error={fe.homeSiteId}>
              {({ inputId }) => (
                <select
                  id={inputId}
                  disabled={!writable}
                  className="h-11 rounded-md border border-input bg-card px-3"
                  value={d.homeSiteId}
                  onChange={set("homeSiteId")}
                >
                  <option value="">{tq("noSite")}</option>
                  {sites.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              )}
            </Field>
            <Field label={t("startDate")} error={fe.employmentStart}>
              {({ inputId }) => (
                <Input
                  id={inputId}
                  type="date"
                  disabled={!writable}
                  value={d.employmentStart}
                  onChange={set("employmentStart")}
                />
              )}
            </Field>
            <Field label={t("endDate")} error={fe.employmentEnd}>
              {({ inputId }) => (
                <Input
                  id={inputId}
                  type="date"
                  disabled={!writable}
                  value={d.employmentEnd}
                  onChange={set("employmentEnd")}
                />
              )}
            </Field>
            <Field label={tq("language")}>
              {({ inputId }) => (
                <select
                  id={inputId}
                  disabled={!writable}
                  className="h-11 rounded-md border border-input bg-card px-3"
                  value={d.preferredLanguage}
                  onChange={set("preferredLanguage")}
                >
                  {STAFF_LANGUAGES.map((l) => (
                    <option key={l} value={l}>
                      {tq(`lang.${l}`)}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          </div>
          <FormSuccess message={message} />
          <FormError message={error} />
          {writable ? (
            <div>
              <Button type="submit" icon={Save} loading={busy}>
                {tc("save")}
              </Button>
            </div>
          ) : null}
        </form>
      </CardContent>
    </Card>
  );
}

function PayTab({ guardId }: { guardId: string }) {
  const t = useTranslations("pay");
  const tc = useTranslations("common");
  const format = useFormatter();
  const { session, can } = useSession();
  const canWrite = can("pay.write");
  const company = session!.company;
  const [pay, setPay] = useState<Pay | null>(null);
  const [salary, setSalary] = useState("");
  const [from, setFrom] = useState("");
  const [reason, setReason] = useState("");
  const [allowances, setAllowances] = useState<AllowanceDraft[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [fe, setFe] = useState<Record<string, string>>({});

  const load = useCallback(() => {
    api<Pay>(`/v1/staff/${guardId}/pay`)
      .then((p) => {
        setPay(p);
        setFrom((f) => f || p.payPeriodStart);
        // Start from the latest salary's allowances, so a raise keeps them unless changed.
        setAllowances((a) => a ?? draftsFrom((p.upcoming ?? p.current)?.allowances, p.currency));
      })
      .catch((err) => setError(errorText(err, tc("error"), tc("offline"))));
  }, [guardId, tc]);
  useEffect(load, [load]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setMessage(null);
    setFe({});
    try {
      await api(`/v1/staff/${guardId}/pay`, {
        method: "POST",
        body: {
          monthlySalary: salary,
          effectiveFrom: from,
          reason: reason || undefined,
          allowances: draftsToInput(allowances ?? []),
        },
      });
      setMessage(t("saved"));
      setSalary("");
      setReason("");
      setAllowances(null);
      load();
    } catch (err) {
      if (err instanceof ApiError) setFe(err.fieldErrors);
      setError(errorText(err, tc("error"), tc("offline")));
    } finally {
      setBusy(false);
    }
  }

  if (!pay) return <Skeleton className="h-64 w-full" />;
  const m = (x: string | null | undefined) => showMoney(x, pay.currency, company.locale);
  const today = localDateOf(new Date(), company.timezone);

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardHeader>
          <CardTitle>{t("current")}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-2">
          {pay.current ? (
            <>
              <p className="text-3xl font-bold tabular-nums">{m(pay.current.amountMinor)}</p>
              <AllowancesLine
                rows={pay.current.allowances}
                currency={pay.currency}
                locale={company.locale}
              />
              <p className="text-sm text-muted-foreground">
                {t("since", {
                  date: format.dateTime(new Date(pay.current.effectiveFrom), {
                    dateStyle: "medium",
                  }),
                })}
              </p>
              {pay.dailyWage?.amountMinor ? (
                <p className="rounded-md bg-muted px-3 py-2 text-sm">
                  <span className="font-semibold">
                    {t("dailyThisMonth", { amount: m(pay.dailyWage.amountMinor) })}
                  </span>{" "}
                  <span className="text-muted-foreground">
                    {t(pay.dailyWage.estimate ? "divisorEstimate" : "divisor", {
                      salary: m(pay.current.amountMinor),
                      days: pay.dailyWage.divisor ?? 0,
                    })}
                  </span>
                </p>
              ) : pay.dailyWage?.reason ? (
                <p className="text-sm text-muted-foreground">{t("noShiftsYet")}</p>
              ) : null}
            </>
          ) : (
            <p className="text-muted-foreground">{t("none")}</p>
          )}
          {pay.upcoming ? (
            <StatusChip
              status="warn"
              label={t("upcoming", {
                amount: m(pay.upcoming.amountMinor),
                date: format.dateTime(new Date(pay.upcoming.effectiveFrom), {
                  dateStyle: "medium",
                }),
              })}
            />
          ) : null}
        </CardContent>
      </Card>

      {canWrite ? (
        <Card>
          <CardHeader>
            <CardTitle>{pay.current ? t("change") : t("set")}</CardTitle>
          </CardHeader>
          <CardContent>
            <form onSubmit={save} className="flex flex-col gap-4" noValidate>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label={t("monthly", { currency: pay.currency })} error={fe.monthlySalary}>
                  {({ inputId, invalid }) => (
                    <Input
                      id={inputId}
                      inputMode="decimal"
                      aria-invalid={invalid || undefined}
                      value={salary}
                      onChange={(e) => setSalary(e.target.value)}
                    />
                  )}
                </Field>
                <Field
                  label={t("from")}
                  hint={from < today ? t("backdated") : undefined}
                  error={fe.effectiveFrom}
                >
                  {({ inputId, describedBy }) => (
                    <Input
                      id={inputId}
                      type="date"
                      aria-describedby={describedBy}
                      value={from}
                      onChange={(e) => setFrom(e.target.value)}
                    />
                  )}
                </Field>
              </div>
              <AllowancesEditor
                value={allowances ?? []}
                onChange={setAllowances}
                currency={pay.currency}
                errors={fe}
              />
              <WagePreview
                salaryText={salary}
                pay={company.settings.pay}
                currency={pay.currency}
                locale={company.locale}
                scheduledWorkDays={pay.scheduledWorkDays}
              />
              {pay.current ? (
                <Field label={t("reason")} hint={t("reasonHint")} error={fe.reason}>
                  {({ inputId, invalid, describedBy }) => (
                    <Input
                      id={inputId}
                      aria-describedby={describedBy}
                      aria-invalid={invalid || undefined}
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                    />
                  )}
                </Field>
              ) : null}
              <FormSuccess message={message} />
              <FormError message={error} />
              <div>
                <Button
                  type="submit"
                  icon={Save}
                  loading={busy}
                  disabled={!salary.trim() || (Boolean(pay.current) && !reason.trim())}
                >
                  {t("save")}
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>{t("history")}</CardTitle>
        </CardHeader>
        <CardContent>
          {pay.history.length === 0 ? (
            <p className="text-muted-foreground">{t("noHistory")}</p>
          ) : (
            <ul className="divide-y">
              {pay.history.map((h) => (
                <li key={h.id} className="flex flex-wrap items-center gap-3 py-3 text-sm">
                  <span className="w-32 font-semibold tabular-nums">{m(h.amountMinor)}</span>
                  <span className="w-36">
                    {t("fromDate", {
                      date: format.dateTime(new Date(h.effectiveFrom), { dateStyle: "medium" }),
                    })}
                  </span>
                  <span className="flex-1 text-muted-foreground">
                    {h.reason ?? (h.source === "import" ? t("fromImport") : "")}
                    <AllowancesLine
                      rows={h.allowances}
                      currency={pay.currency}
                      locale={company.locale}
                    />
                  </span>
                  <span className="text-muted-foreground">
                    {h.createdBy ?? t("system")} ·{" "}
                    {format.dateTime(new Date(h.createdAt), { dateStyle: "medium" })}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

/** One guard: details, phone, pay. */
type Tab = "details" | "pay" | "clockins";

export default function GuardPage() {
  const t = useTranslations("staff");
  const tc = useTranslations("common");
  const format = useFormatter();
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const { can } = useSession();
  const [guard, setGuard] = useState<Guard | null>(null);
  const [sites, setSites] = useState<{ id: string; name: string }[]>([]);
  const [tab, setTab] = useState<Tab>("details");
  const [version, setVersion] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(() => {
    api<Guard>(`/v1/staff/${id}`)
      .then((g) => {
        setGuard(g);
        setVersion((v) => v + 1);
      })
      .catch((err) => setError(errorText(err, tc("error"), tc("offline"))));
  }, [id, tc]);
  useEffect(load, [load]);
  useEffect(() => {
    api<{ id: string; name: string }[]>("/v1/sites")
      .then(setSites)
      .catch(() => undefined);
  }, []);

  async function act(fn: () => Promise<unknown>, ok: string) {
    setError(null);
    setMessage(null);
    try {
      await fn();
      setMessage(ok);
      load();
    } catch (err) {
      setError(errorText(err, tc("error"), tc("offline")));
    }
  }

  const writable = can("staff.write");

  return (
    <div className="max-w-4xl">
      <Link
        href="/staff"
        className="mb-4 inline-flex items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground [&_svg]:size-4"
      >
        <ArrowLeft aria-hidden />
        {t("title")}
      </Link>
      {!guard ? (
        <>
          <FormError message={error} />
          <Skeleton className="h-64 w-full" />
        </>
      ) : (
        <>
          <PageHeader
            title={guard.fullName}
            description={`${guard.badgeNumber}${guard.homeSiteName ? ` · ${guard.homeSiteName}` : ""}`}
            action={
              writable ? (
                <div className="flex flex-wrap gap-2">
                  {guard.status === "active" ? (
                    <Button
                      variant="secondary"
                      icon={PowerOff}
                      onClick={() => {
                        if (window.confirm(t("confirmOff", { name: guard.fullName })))
                          void act(
                            () =>
                              api(`/v1/staff/${guard.id}/status`, {
                                method: "POST",
                                body: { status: "disabled" },
                              }),
                            t("switchedOff"),
                          );
                      }}
                    >
                      {t("switchOff")}
                    </Button>
                  ) : (
                    <Button
                      variant="secondary"
                      icon={Power}
                      onClick={() =>
                        void act(
                          () =>
                            api(`/v1/staff/${guard.id}/status`, {
                              method: "POST",
                              body: { status: "active" },
                            }),
                          t("switchedOn"),
                        )
                      }
                    >
                      {t("switchOn")}
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    icon={Trash2}
                    onClick={() => {
                      if (window.confirm(t("confirmRemove", { name: guard.fullName })))
                        void api(`/v1/staff/${guard.id}`, { method: "DELETE" })
                          .then(() => router.push("/staff"))
                          .catch((err) => setError(errorText(err, tc("error"), tc("offline"))));
                    }}
                  >
                    {t("remove")}
                  </Button>
                </div>
              ) : null
            }
          />
          <div className="mb-4 flex flex-col gap-3">
            <FormSuccess message={message} />
            <FormError message={error} />
          </div>
          <div className="mb-4 flex flex-wrap items-center gap-3 text-sm">
            <StatusChip
              status={guard.status === "active" ? "ok" : "idle"}
              label={guard.status === "active" ? t("statusActive") : t("statusDisabled")}
            />
            <span className="flex items-center gap-1 text-muted-foreground">
              <Smartphone aria-hidden className="size-4" />
              {guard.device
                ? t("phoneLinked", { model: guard.device.model ?? guard.device.platform })
                : t("noPhone")}
            </span>
            {guard.device && can("staff.activation") ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={() =>
                  void act(
                    () => api(`/v1/staff/${guard.id}/device-reset`, { method: "POST" }),
                    t("phoneReset"),
                  )
                }
              >
                {t("resetPhone")}
              </Button>
            ) : null}
            <span className="text-muted-foreground">
              {t("lastSeen")}:{" "}
              {guard.lastLoginAt ? format.relativeTime(new Date(guard.lastLoginAt)) : t("never")}
            </span>
          </div>
          {guard.status === "active" && can("staff.activation") ? (
            <SendAppCard guardId={guard.id} guardName={guard.fullName} phone={guard.phone} />
          ) : null}
          <div role="tablist" className="mb-4 flex gap-1 border-b">
            {(
              [
                "details",
                ...(can("attendance.review") ? ["clockins"] : []),
                ...(can("pay.read") ? ["pay"] : []),
              ] as Tab[]
            ).map((k) => (
              <button
                key={k}
                role="tab"
                aria-selected={tab === k}
                className={`-mb-px border-b-2 px-4 py-2 font-semibold ${tab === k ? "border-primary text-foreground" : "border-transparent text-muted-foreground"}`}
                onClick={() => setTab(k)}
              >
                {k === "clockins" ? (
                  <span className="flex items-center gap-1">
                    <Fingerprint aria-hidden className="size-4" />
                    {t("clockInsTab")}
                  </span>
                ) : k === "pay" ? (
                  <span className="flex items-center gap-1">
                    <Wallet aria-hidden className="size-4" />
                    {t("payTab")}
                  </span>
                ) : (
                  t("detailsTab")
                )}
              </button>
            ))}
          </div>
          {tab === "details" ? (
            <Details key={version} guard={guard} sites={sites} onSaved={load} />
          ) : tab === "clockins" ? (
            <div className="flex flex-col gap-4">
              <ReferencePhoto guardId={guard.id} canReview />
              <ClockIns guardId={guard.id} canCorrect={can("attendance.correct")} />
            </div>
          ) : (
            <PayTab guardId={guard.id} />
          )}
          {can("privacy.manage") ? (
            <PrivacyCard guard={guard} onErased={() => router.push("/staff?erased=1")} />
          ) : null}
        </>
      )}
    </div>
  );
}
