"use client";

import { STAFF_LANGUAGES } from "@guardops/shared";
import { Save, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/field";
import { FormError } from "@/components/ui/form-error";
import { api, ApiError, errorText } from "@/lib/api";
import { useSession } from "@/lib/session";
import { WagePreview } from "./wage-preview";

/**
 * Quick add (spec §12.2): name, phone, badge, site, shift pattern and salary in one drawer. The guard
 * gets their shifts straight away when a pattern is picked.
 */
export function QuickAddDrawer({
  sites,
  onClose,
  onAdded,
}: {
  sites: { id: string; name: string }[];
  onClose: () => void;
  onAdded: (message: string) => void;
}) {
  const t = useTranslations("staff.quickAdd");
  const ts = useTranslations("staff");
  const tc = useTranslations("common");
  const { session, can } = useSession();
  const canPay = can("pay.write");
  const [d, setD] = useState({
    fullName: "",
    badgeNumber: "",
    phone: "",
    homeSiteId: "",
    rosterTemplateId: "",
    monthlySalary: "",
    preferredLanguage: "en" as (typeof STAFF_LANGUAGES)[number],
  });
  const [patterns, setPatterns] = useState<
    { id: string; name: string; startTime: string; durationMinutes: number }[]
  >([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fe, setFe] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!d.homeSiteId) {
      setPatterns([]);
      return;
    }
    api<typeof patterns>(`/v1/roster-templates?siteId=${d.homeSiteId}`)
      .then(setPatterns)
      .catch(() => setPatterns([]));
  }, [d.homeSiteId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setFe({});
    try {
      const r = await api<{ id: string; shiftsAssigned: number }>("/v1/staff/quick-add", {
        method: "POST",
        body: { ...d, monthlySalary: canPay ? d.monthlySalary : "" },
      });
      onAdded(
        r.shiftsAssigned
          ? t("addedWithShifts", { name: d.fullName, count: r.shiftsAssigned })
          : t("added", { name: d.fullName }),
      );
    } catch (err) {
      if (err instanceof ApiError) setFe(err.fieldErrors);
      setError(errorText(err, tc("error"), tc("offline")));
    } finally {
      setBusy(false);
    }
  }

  const set = (k: keyof typeof d) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setD({ ...d, [k]: e.target.value });

  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-black/40" onClick={onClose}>
      <aside
        role="dialog"
        aria-modal="true"
        aria-labelledby="quick-add-title"
        className="flex h-full w-full max-w-md flex-col overflow-y-auto bg-card p-6 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-6 flex items-center justify-between">
          <h2 id="quick-add-title" className="text-xl font-bold">
            {t("title")}
          </h2>
          <Button
            size="icon"
            variant="ghost"
            icon={X}
            aria-label={tc("cancel")}
            onClick={onClose}
          />
        </div>
        <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
          <Field label={ts("name")} error={fe.fullName}>
            {({ inputId, invalid }) => (
              <Input
                id={inputId}
                autoFocus
                aria-invalid={invalid || undefined}
                value={d.fullName}
                onChange={set("fullName")}
              />
            )}
          </Field>
          <Field label={ts("badge")} hint={t("badgeHint")} error={fe.badgeNumber}>
            {({ inputId, invalid, describedBy }) => (
              <Input
                id={inputId}
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                value={d.badgeNumber}
                onChange={set("badgeNumber")}
              />
            )}
          </Field>
          <Field label={ts("phone")} hint={t("phoneHint")} error={fe.phone}>
            {({ inputId, invalid, describedBy }) => (
              <Input
                id={inputId}
                type="tel"
                aria-describedby={describedBy}
                aria-invalid={invalid || undefined}
                value={d.phone}
                onChange={set("phone")}
              />
            )}
          </Field>
          <Field label={ts("homeSite")} hint={t("siteHint")} error={fe.homeSiteId}>
            {({ inputId, describedBy }) => (
              <select
                id={inputId}
                aria-describedby={describedBy}
                className="h-11 rounded-md border border-input bg-card px-3"
                value={d.homeSiteId}
                onChange={set("homeSiteId")}
              >
                <option value="">{t("noSite")}</option>
                {sites.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            )}
          </Field>
          {patterns.length ? (
            <Field label={t("pattern")} hint={t("patternHint")} error={fe.rosterTemplateId}>
              {({ inputId, describedBy }) => (
                <select
                  id={inputId}
                  aria-describedby={describedBy}
                  className="h-11 rounded-md border border-input bg-card px-3"
                  value={d.rosterTemplateId}
                  onChange={set("rosterTemplateId")}
                >
                  <option value="">{t("noPattern")}</option>
                  {patterns.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} · {p.startTime} ({Math.round(p.durationMinutes / 60)} h)
                    </option>
                  ))}
                </select>
              )}
            </Field>
          ) : null}
          {canPay ? (
            <Field
              label={t("salary", { currency: session!.company.currency })}
              error={fe.monthlySalary}
            >
              {({ inputId, invalid }) => (
                <div className="flex flex-col gap-2">
                  <Input
                    id={inputId}
                    inputMode="decimal"
                    aria-invalid={invalid || undefined}
                    value={d.monthlySalary}
                    onChange={set("monthlySalary")}
                  />
                  <WagePreview
                    salaryText={d.monthlySalary}
                    pay={session!.company.settings.pay}
                    currency={session!.company.currency}
                    locale={session!.company.locale}
                  />
                </div>
              )}
            </Field>
          ) : null}
          <Field label={t("language")}>
            {({ inputId }) => (
              <select
                id={inputId}
                className="h-11 rounded-md border border-input bg-card px-3"
                value={d.preferredLanguage}
                onChange={set("preferredLanguage")}
              >
                {STAFF_LANGUAGES.map((l) => (
                  <option key={l} value={l}>
                    {t(`lang.${l}`)}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <FormError message={error} />
          <Button
            type="submit"
            size="lg"
            icon={Save}
            loading={busy}
            disabled={d.fullName.trim().length < 2 || !d.badgeNumber.trim()}
          >
            {t("save")}
          </Button>
        </form>
      </aside>
    </div>
  );
}
