"use client";

import { COUNTRY_PRESETS, type TenantStatus, type UiStatus } from "@guardops/shared";
import { Building2, Globe, LogOut, Pause, Play, Plus, Send, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useFormatter, useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { Field, Input } from "@/components/ui/field";
import { FormError, FormSuccess } from "@/components/ui/form-error";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusChip } from "@/components/ui/status-chip";
import { api, ApiError, errorText } from "@/lib/api";

interface TenantRow {
  id: string;
  name: string;
  slug: string;
  status: TenantStatus;
  country: string;
  staff: number;
  guards: number;
  createdAt: string;
  lastActivityAt: string | null;
  onboardingCompletedAt: string | null;
  /** WhatsApp + SMS allowance per month (Phase 7). */
  messageQuotaMonthly: number;
}

const STATUS_UI: Record<TenantStatus, UiStatus> = {
  trial: "warn",
  active: "ok",
  past_due: "warn",
  suspended: "danger",
  archived: "idle",
};

function CreateCompany({ onCreated }: { onCreated: () => void }) {
  const t = useTranslations();
  const [name, setName] = useState("");
  const [country, setCountry] = useState<string>(COUNTRY_PRESETS[0].code);
  const [ownerName, setOwnerName] = useState("");
  const [ownerEmail, setOwnerEmail] = useState("");
  const [trialDays, setTrialDays] = useState(14);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const preset = COUNTRY_PRESETS.find((c) => c.code === country)!;
    setBusy(true);
    setError(null);
    try {
      await api("/v1/platform/tenants", {
        method: "POST",
        body: {
          name,
          country,
          timezone: preset.timezone,
          currency: preset.currency,
          locale: preset.locale,
          ownerName,
          ownerEmail,
          trialDays,
        },
      });
      onCreated();
    } catch (err) {
      if (err instanceof ApiError) setFieldErrors(err.fieldErrors);
      setError(errorText(err, t("common.error"), t("common.offline")));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={t("wizard.company.name")} error={fieldErrors.name}>
          {({ inputId }) => (
            <Input id={inputId} value={name} onChange={(e) => setName(e.target.value)} />
          )}
        </Field>
        <Field label={t("wizard.company.country")}>
          {({ inputId }) => (
            <select
              id={inputId}
              value={country}
              onChange={(e) => setCountry(e.target.value)}
              className="h-11 rounded-md border border-input bg-card px-3"
            >
              {COUNTRY_PRESETS.map((c) => (
                <option key={c.code} value={c.code}>
                  {c.name} ({c.currency})
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label={t("platform.ownerName")} error={fieldErrors.ownerName}>
          {({ inputId }) => (
            <Input id={inputId} value={ownerName} onChange={(e) => setOwnerName(e.target.value)} />
          )}
        </Field>
        <Field label={t("platform.ownerEmail")} error={fieldErrors.ownerEmail}>
          {({ inputId }) => (
            <Input
              id={inputId}
              type="email"
              value={ownerEmail}
              onChange={(e) => setOwnerEmail(e.target.value)}
            />
          )}
        </Field>
        <Field label={t("platform.trialDays")}>
          {({ inputId }) => (
            <Input
              id={inputId}
              type="number"
              min={0}
              max={90}
              value={trialDays}
              onChange={(e) => setTrialDays(Math.trunc(Number(e.target.value)))}
              className="w-28 text-right"
            />
          )}
        </Field>
      </div>
      <FormError message={error} />
      <div>
        <Button
          type="submit"
          icon={Send}
          loading={busy}
          disabled={!name || !ownerName || !ownerEmail}
        >
          {t("platform.create")}
        </Button>
      </div>
    </form>
  );
}

/** Platform console → Companies (spec §12.4). Billing, plans and usage arrive in Phase 9. */
export default function PlatformCompaniesPage() {
  const t = useTranslations();
  const format = useFormatter();
  const router = useRouter();
  const [me, setMe] = useState<{ user: { fullName: string }; permissions: string[] } | null>(null);
  const [rows, setRows] = useState<TenantRow[] | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [m, list] = await Promise.all([
        api<{ user: { fullName: string }; permissions: string[] }>("/v1/platform/auth/me"),
        api<{ items: TenantRow[] }>("/v1/platform/tenants?limit=100"),
      ]);
      setMe(m);
      setRows(list.items);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) router.replace("/platform/login");
      else setError(errorText(err, t("common.error"), t("common.offline")));
    }
  }, [router, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const canWrite = !!me?.permissions.includes("platform.tenants.write");

  async function setStatus(row: TenantRow, status: TenantStatus) {
    const reason = window.prompt(
      status === "suspended"
        ? `${t("platform.confirmSuspend", { name: row.name })}\n\n${t("platform.reason")}`
        : t("platform.reason"),
    );
    if (!reason || reason.trim().length < 3) return;
    try {
      await api(`/v1/platform/tenants/${row.id}/status`, {
        method: "POST",
        body: { status, reason },
      });
      await load();
    } catch (err) {
      setError(errorText(err, t("common.error"), t("common.offline")));
    }
  }

  async function setQuota(row: TenantRow) {
    const raw = window.prompt(
      t("platform.quotaPrompt", { name: row.name }),
      String(row.messageQuotaMonthly),
    );
    if (raw === null) return;
    const n = Number(raw.trim());
    if (!Number.isInteger(n) || n < 0) return setError(t("platform.quotaInvalid"));
    const reason = window.prompt(t("platform.reason"));
    if (!reason || reason.trim().length < 3) return;
    try {
      await api(`/v1/platform/tenants/${row.id}/message-quota`, {
        method: "POST",
        body: { messageQuotaMonthly: n, reason },
      });
      await load();
    } catch (err) {
      setError(errorText(err, t("common.error"), t("common.offline")));
    }
  }

  return (
    <main className="mx-auto w-full max-w-6xl p-4 lg:p-8">
      <header className="mb-6 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-lg font-bold [&_svg]:size-6">
          <Globe className="text-primary" aria-hidden />
          {process.env.NEXT_PUBLIC_APP_NAME ?? "GuardOps"} · Platform
        </div>
        {me ? (
          <div className="flex items-center gap-2 text-sm">
            <span className="hidden sm:inline">{me.user.fullName}</span>
            <Button
              variant="ghost"
              size="sm"
              icon={LogOut}
              onClick={() =>
                void api("/v1/platform/auth/logout", { method: "POST", body: {} })
                  .catch(() => undefined)
                  .then(() => router.replace("/platform/login"))
              }
            >
              {t("common.signOut")}
            </Button>
          </div>
        ) : null}
      </header>

      <PageHeader
        title={t("platform.companies")}
        description={t("platform.companiesBody")}
        action={
          canWrite ? (
            <Button
              icon={showCreate ? X : Plus}
              variant={showCreate ? "secondary" : "primary"}
              onClick={() => setShowCreate((s) => !s)}
            >
              {showCreate ? t("common.cancel") : t("platform.new")}
            </Button>
          ) : null
        }
      />

      {showCreate ? (
        <Card className="mb-6">
          <CardHeader>
            <CardTitle>{t("platform.createTitle")}</CardTitle>
          </CardHeader>
          <CardContent>
            <CreateCompany
              onCreated={() => {
                setShowCreate(false);
                setMessage(t("platform.created"));
                void load();
              }}
            />
          </CardContent>
        </Card>
      ) : null}

      <div className="mb-4 flex flex-col gap-3">
        <FormSuccess message={message} />
        <FormError message={error} />
      </div>

      {!rows ? (
        <div className="flex flex-col gap-2">
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-16 w-full" />
        </div>
      ) : rows.length === 0 ? (
        <EmptyState
          icon={Building2}
          title={t("platform.companies")}
          body={t("platform.companiesBody")}
          actionLabel={t("platform.new")}
          onAction={() => setShowCreate(true)}
        />
      ) : (
        <Card className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="border-b bg-muted/50 text-left">
              <tr>
                <th className="px-4 py-3 font-semibold">{t("platform.companies")}</th>
                <th className="px-4 py-3 font-semibold">{t("users.status")}</th>
                <th className="px-4 py-3 text-right font-semibold">{t("platform.staff")}</th>
                <th className="px-4 py-3 text-right font-semibold">{t("platform.guards")}</th>
                <th className="px-4 py-3 text-right font-semibold">{t("platform.quota")}</th>
                <th className="px-4 py-3 font-semibold">{t("platform.lastActivity")}</th>
                <th className="px-4 py-3" />
              </tr>
            </thead>
            <tbody className="divide-y">
              {rows.map((r) => (
                <tr key={r.id}>
                  <td className="px-4 py-3">
                    <p className="font-semibold">{r.name}</p>
                    <p className="text-muted-foreground">
                      {r.country} ·{" "}
                      {format.dateTime(new Date(r.createdAt), { dateStyle: "medium" })}
                    </p>
                  </td>
                  <td className="px-4 py-3">
                    <StatusChip
                      size="sm"
                      status={STATUS_UI[r.status]}
                      label={t(`platform.status.${r.status}`)}
                    />
                  </td>
                  <td className="px-4 py-3 text-right tabular-nums">{r.staff}</td>
                  <td className="px-4 py-3 text-right tabular-nums">{r.guards}</td>
                  <td className="px-4 py-3 text-right tabular-nums">
                    {canWrite ? (
                      <button
                        type="button"
                        className="font-medium text-primary underline"
                        aria-label={t("platform.quotaChange", { name: r.name })}
                        onClick={() => void setQuota(r)}
                      >
                        {format.number(r.messageQuotaMonthly)}
                      </button>
                    ) : (
                      format.number(r.messageQuotaMonthly)
                    )}
                  </td>
                  <td className="px-4 py-3 text-muted-foreground">
                    {r.lastActivityAt ? format.relativeTime(new Date(r.lastActivityAt)) : "—"}
                  </td>
                  <td className="px-4 py-3 text-right">
                    {canWrite && r.status !== "archived" ? (
                      r.status === "suspended" ? (
                        <Button
                          size="sm"
                          variant="success"
                          icon={Play}
                          onClick={() => void setStatus(r, "active")}
                        >
                          {t("platform.reactivate")}
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          variant="danger"
                          icon={Pause}
                          onClick={() => void setStatus(r, "suspended")}
                        >
                          {t("platform.suspend")}
                        </Button>
                      )
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
    </main>
  );
}
