"use client";

import { Save } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { CompanyForm, type CompanyDraft } from "@/components/company/company-forms";
import { LogoUpload } from "@/components/company/logo-upload";
import { BackToSettings } from "@/components/company/settings-editor";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { FormError, FormSuccess } from "@/components/ui/form-error";
import { PageHeader } from "@/components/ui/page-header";
import { api, ApiError, errorText } from "@/lib/api";
import { useSession } from "@/lib/session";

/** Settings → Company & branding (the editable version of wizard step 1). */
export default function CompanySettingsPage() {
  const t = useTranslations();
  const { session, reload, can } = useSession();
  const c = session!.company;
  const [draft, setDraft] = useState<CompanyDraft>({
    name: c.name,
    country: c.country,
    timezone: c.timezone,
    currency: c.currency,
    locale: c.locale,
    primaryColor: c.branding.primaryColor,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [saved, setSaved] = useState(false);
  const readOnly = !can("company.write") || c.status === "suspended" || !!session?.impersonation;

  async function save() {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const { primaryColor, ...rest } = draft;
      await api("/v1/company/profile", {
        method: "PUT",
        body: { ...rest, branding: { primaryColor, logoKey: c.branding.logoKey } },
      });
      await reload();
      setSaved(true);
      setFieldErrors({});
    } catch (err) {
      if (err instanceof ApiError) setFieldErrors(err.fieldErrors);
      setError(errorText(err, t("common.error"), t("common.offline")));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="max-w-2xl">
      <BackToSettings />
      <PageHeader
        title={t("settings.company")}
        description={t("settings.companyBody")}
        action={
          readOnly ? null : (
            <Button icon={Save} loading={busy} onClick={() => void save()}>
              {t("common.save")}
            </Button>
          )
        }
      />
      <Card className="mb-4 p-5 sm:p-6">
        <LogoUpload readOnly={readOnly} />
      </Card>
      <Card className="p-5 sm:p-6">
        <fieldset disabled={readOnly} className="contents">
          <CompanyForm
            value={draft}
            onChange={(v) => {
              setSaved(false);
              setDraft(v);
            }}
            errors={fieldErrors}
          />
        </fieldset>
      </Card>
      <div className="mt-4 flex flex-col gap-3">
        <FormError message={error} />
        <FormSuccess message={saved ? t("common.saved") : null} />
      </div>
    </div>
  );
}
