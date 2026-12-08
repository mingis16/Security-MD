"use client";

import { parseMoney, PLAN_FEATURES } from "@guardops/shared";
import { Archive, ArchiveRestore, Pencil, Plus, Save, Trash2, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { usePlatform } from "@/components/platform/platform-frame";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/field";
import { FormError, FormSuccess } from "@/components/ui/form-error";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusChip } from "@/components/ui/status-chip";
import { api, ApiError, errorText } from "@/lib/api";
import { minorToDecimal, type Plan } from "@/lib/billing";
import { showMoney } from "@/lib/money";

interface Draft {
  code: string;
  name: string;
  description: string;
  isTrial: boolean;
  prices: { currency: string; amount: string }[];
  features: Plan["features"];
  maxGuards: string;
  messageQuotaMonthly: string;
  photoRetentionDaysMax: string;
}

const EMPTY: Draft = {
  code: "",
  name: "",
  description: "",
  isTrial: false,
  prices: [{ currency: "SLE", amount: "" }],
  features: {
    clientPortal: true,
    whatsapp: true,
    sms: true,
    patrolPhotoNotes: true,
    patrolVoiceNotes: false,
    faceMatch: false,
  },
  maxGuards: "500",
  messageQuotaMonthly: "1000",
  photoRetentionDaysMax: "90",
};

const toDraft = (p: Plan): Draft => ({
  code: p.code,
  name: p.name,
  description: p.description,
  isTrial: p.isTrial,
  prices: Object.entries(p.prices).map(([currency, minor]) => ({
    currency,
    amount: minorToDecimal(minor, currency),
  })),
  features: p.features,
  maxGuards: p.limits.maxGuards === null ? "" : String(p.limits.maxGuards),
  messageQuotaMonthly: String(p.limits.messageQuotaMonthly),
  photoRetentionDaysMax: String(p.limits.photoRetentionDaysMax),
});

function PlanForm({
  initial,
  mode,
  onDone,
  onCancel,
}: {
  initial: Draft;
  mode: "create" | "update";
  onDone: () => void;
  onCancel: () => void;
}) {
  const t = useTranslations();
  const [d, setD] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const prices: Record<string, string> = {};
    for (const p of d.prices) {
      const cur = p.currency.trim().toUpperCase();
      if (!cur && !p.amount.trim()) continue;
      const minor = /^[A-Z]{3}$/.test(cur) ? parseMoney(p.amount, cur) : null;
      if (minor === null || minor < 0n)
        return setError(t("console.badPrice", { currency: cur || "?" }));
      prices[cur] = minor.toString();
    }
    setBusy(true);
    setError(null);
    setFieldErrors({});
    try {
      await api(mode === "create" ? "/v1/platform/plans" : `/v1/platform/plans/${d.code}`, {
        method: "POST",
        body: {
          code: d.code,
          name: d.name,
          description: d.description,
          isTrial: d.isTrial,
          prices,
          features: d.features,
          limits: {
            maxGuards: d.maxGuards.trim() === "" ? null : Number(d.maxGuards),
            messageQuotaMonthly: Number(d.messageQuotaMonthly),
            photoRetentionDaysMax: Number(d.photoRetentionDaysMax),
          },
        },
      });
      onDone();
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
        <Field
          label={t("console.planCode")}
          hint={t("console.planCodeHint")}
          error={fieldErrors.code}
        >
          {({ inputId }) => (
            <Input
              id={inputId}
              value={d.code}
              disabled={mode === "update"}
              onChange={(e) => setD({ ...d, code: e.target.value.toLowerCase() })}
            />
          )}
        </Field>
        <Field label={t("console.planName")} error={fieldErrors.name}>
          {({ inputId }) => (
            <Input
              id={inputId}
              value={d.name}
              onChange={(e) => setD({ ...d, name: e.target.value })}
            />
          )}
        </Field>
        <Field label={t("console.planDescription")} className="sm:col-span-2">
          {({ inputId }) => (
            <Input
              id={inputId}
              value={d.description}
              onChange={(e) => setD({ ...d, description: e.target.value })}
            />
          )}
        </Field>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          className="size-5"
          checked={d.isTrial}
          onChange={(e) => setD({ ...d, isTrial: e.target.checked })}
        />
        {t("console.isTrial")}
      </label>

      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-sm font-semibold">{t("console.pricesTitle")}</legend>
        <p className="text-sm text-muted-foreground">{t("console.pricesBody")}</p>
        {d.prices.map((p, i) => (
          <div key={i} className="flex items-end gap-2">
            <Input
              aria-label={t("console.currency")}
              value={p.currency}
              maxLength={3}
              placeholder="SLE"
              onChange={(e) =>
                setD({
                  ...d,
                  prices: d.prices.map((x, j) =>
                    j === i ? { ...x, currency: e.target.value.toUpperCase() } : x,
                  ),
                })
              }
              className="w-24"
            />
            <Input
              aria-label={t("console.pricePerGuard")}
              value={p.amount}
              inputMode="decimal"
              placeholder="50.00"
              onChange={(e) =>
                setD({
                  ...d,
                  prices: d.prices.map((x, j) => (j === i ? { ...x, amount: e.target.value } : x)),
                })
              }
              className="w-36 text-right"
            />
            <Button
              size="icon"
              variant="ghost"
              icon={Trash2}
              aria-label={t("console.removePrice")}
              onClick={() => setD({ ...d, prices: d.prices.filter((_, j) => j !== i) })}
            />
          </div>
        ))}
        <div>
          <Button
            size="sm"
            variant="secondary"
            icon={Plus}
            onClick={() => setD({ ...d, prices: [...d.prices, { currency: "", amount: "" }] })}
          >
            {t("console.addPrice")}
          </Button>
        </div>
      </fieldset>

      <div className="grid gap-4 sm:grid-cols-3">
        <Field label={t("console.limits.maxGuards")} hint={t("console.blankNoLimit")}>
          {({ inputId }) => (
            <Input
              id={inputId}
              type="number"
              min={1}
              value={d.maxGuards}
              onChange={(e) => setD({ ...d, maxGuards: e.target.value })}
              className="text-right"
            />
          )}
        </Field>
        <Field label={t("console.limits.messageQuotaMonthly")}>
          {({ inputId }) => (
            <Input
              id={inputId}
              type="number"
              min={0}
              value={d.messageQuotaMonthly}
              onChange={(e) => setD({ ...d, messageQuotaMonthly: e.target.value })}
              className="text-right"
            />
          )}
        </Field>
        <Field label={t("console.limits.photoRetentionDaysMax")}>
          {({ inputId }) => (
            <Input
              id={inputId}
              type="number"
              min={7}
              max={730}
              value={d.photoRetentionDaysMax}
              onChange={(e) => setD({ ...d, photoRetentionDaysMax: e.target.value })}
              className="text-right"
            />
          )}
        </Field>
      </div>

      <fieldset className="grid gap-2 sm:grid-cols-3">
        <legend className="mb-1 text-sm font-semibold">{t("console.featuresTitle")}</legend>
        {PLAN_FEATURES.map((k) => (
          <label key={k} className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="size-5"
              checked={d.features[k]}
              onChange={(e) => setD({ ...d, features: { ...d.features, [k]: e.target.checked } })}
            />
            {t(`console.features.${k}`)}
          </label>
        ))}
      </fieldset>

      <FormError message={error} />
      <div className="flex gap-2">
        <Button type="submit" icon={Save} loading={busy} disabled={!d.code || !d.name}>
          {t("common.save")}
        </Button>
        <Button variant="ghost" icon={X} onClick={onCancel}>
          {t("common.cancel")}
        </Button>
      </div>
    </form>
  );
}

/** Platform console → Plans: price per guard per currency, features and limits. */
export default function PlatformPlansPage() {
  const t = useTranslations();
  const { can } = usePlatform();
  const canWrite = can("platform.billing.write");
  const [plans, setPlans] = useState<Plan[] | null>(null);
  const [editing, setEditing] = useState<{ mode: "create" | "update"; draft: Draft } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setPlans(await api<Plan[]>("/v1/platform/plans"));
    } catch (err) {
      setError(errorText(err, t("common.error"), t("common.offline")));
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  async function archive(p: Plan, archived: boolean) {
    try {
      await api(`/v1/platform/plans/${p.code}/archive`, { method: "POST", body: { archived } });
      await load();
    } catch (err) {
      setError(errorText(err, t("common.error"), t("common.offline")));
    }
  }

  return (
    <>
      <PageHeader
        title={t("console.nav.plans")}
        description={t("console.plansBody")}
        action={
          canWrite && !editing ? (
            <Button icon={Plus} onClick={() => setEditing({ mode: "create", draft: EMPTY })}>
              {t("console.newPlan")}
            </Button>
          ) : null
        }
      />
      <div className="mb-4 flex flex-col gap-3">
        <FormSuccess message={message} />
        <FormError message={error} />
      </div>
      {editing ? (
        <Card className="mb-6">
          <CardHeader>
            <CardTitle>
              {editing.mode === "create" ? t("console.newPlan") : t("console.editPlan")}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <PlanForm
              initial={editing.draft}
              mode={editing.mode}
              onCancel={() => setEditing(null)}
              onDone={() => {
                setEditing(null);
                setMessage(t("console.saved"));
                void load();
              }}
            />
          </CardContent>
        </Card>
      ) : null}
      {!plans ? (
        <Skeleton className="h-40 w-full" />
      ) : (
        <div className="grid gap-4 md:grid-cols-3">
          {plans.map((p) => (
            <Card key={p.code} className={p.archivedAt ? "opacity-70" : ""}>
              <CardHeader>
                <CardTitle className="flex flex-wrap items-center gap-2">
                  {p.name}
                  {p.isTrial ? (
                    <StatusChip size="sm" status="warn" label={t("platform.status.trial")} />
                  ) : null}
                  {p.archivedAt ? (
                    <StatusChip size="sm" status="idle" label={t("console.archived")} />
                  ) : null}
                </CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-3 text-sm">
                <p className="text-muted-foreground">{p.description}</p>
                <ul>
                  {Object.entries(p.prices).length === 0 ? (
                    <li className="text-muted-foreground">{t("console.free")}</li>
                  ) : (
                    Object.entries(p.prices).map(([cur, minor]) => (
                      <li key={cur} className="font-medium">
                        {t("console.perGuard", { price: showMoney(minor, cur, "en") })}
                      </li>
                    ))
                  )}
                </ul>
                <p>
                  {t("console.guardLimit")}: {p.limits.maxGuards ?? t("console.noLimit")} ·{" "}
                  {t("platform.quota")}: {p.limits.messageQuotaMonthly}
                </p>
                <p className="text-muted-foreground">
                  {PLAN_FEATURES.filter((k) => p.features[k])
                    .map((k) => t(`console.features.${k}`))
                    .join(" · ")}
                </p>
                <p className="text-muted-foreground">
                  {t("console.companiesOnPlan", { n: p.companies ?? 0 })}
                </p>
                {canWrite ? (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={Pencil}
                      onClick={() => setEditing({ mode: "update", draft: toDraft(p) })}
                    >
                      {t("console.edit")}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={p.archivedAt ? ArchiveRestore : Archive}
                      onClick={() => void archive(p, !p.archivedAt)}
                    >
                      {p.archivedAt ? t("console.restore") : t("console.archive")}
                    </Button>
                  </div>
                ) : null}
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </>
  );
}
