"use client";

import { Save } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { usePlatform } from "@/components/platform/platform-frame";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/field";
import { FormError, FormSuccess } from "@/components/ui/form-error";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { api, ApiError, errorText } from "@/lib/api";

interface Settings {
  fromName: string;
  fromAddress: string;
  paymentInstructions: string;
  invoiceFooter: string;
}

const AREA = "min-h-24 w-full rounded-md border border-input bg-card px-3 py-2 text-sm";

/** Platform console → Settings: who invoices and how companies pay (printed on every invoice). */
export default function PlatformSettingsPage() {
  const t = useTranslations();
  const { can } = usePlatform();
  const canWrite = can("platform.billing.write");
  const [s, setS] = useState<Settings | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    api<Settings>("/v1/platform/settings/billing")
      .then(setS)
      .catch((err) => setError(errorText(err, t("common.error"), t("common.offline"))));
  }, [t]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!s) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    setFieldErrors({});
    try {
      setS(await api<Settings>("/v1/platform/settings/billing", { method: "POST", body: s }));
      setMessage(t("console.saved"));
    } catch (err) {
      if (err instanceof ApiError) setFieldErrors(err.fieldErrors);
      setError(errorText(err, t("common.error"), t("common.offline")));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader title={t("console.nav.settings")} description={t("console.settingsBody")} />
      {!s ? (
        <>
          <FormError message={error} />
          <Skeleton className="h-64 w-full" />
        </>
      ) : (
        <Card>
          <CardContent className="pt-6">
            <form onSubmit={save} className="flex max-w-2xl flex-col gap-4" noValidate>
              <Field label={t("console.fromName")} error={fieldErrors.fromName}>
                {({ inputId }) => (
                  <Input
                    id={inputId}
                    value={s.fromName}
                    disabled={!canWrite}
                    onChange={(e) => setS({ ...s, fromName: e.target.value })}
                  />
                )}
              </Field>
              {(["fromAddress", "paymentInstructions", "invoiceFooter"] as const).map((k) => (
                <Field key={k} label={t(`console.${k}`)} error={fieldErrors[k]}>
                  {({ inputId }) => (
                    <textarea
                      id={inputId}
                      className={AREA}
                      value={s[k]}
                      disabled={!canWrite}
                      onChange={(e) => setS({ ...s, [k]: e.target.value })}
                    />
                  )}
                </Field>
              ))}
              <FormSuccess message={message} />
              <FormError message={error} />
              {canWrite ? (
                <div>
                  <Button type="submit" icon={Save} loading={busy}>
                    {t("common.save")}
                  </Button>
                </div>
              ) : null}
            </form>
          </CardContent>
        </Card>
      )}
    </>
  );
}
