"use client";

import type { TenantSettings } from "@guardops/shared";
import { ArrowLeft, Save } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { FormError, FormSuccess } from "@/components/ui/form-error";
import { PageHeader } from "@/components/ui/page-header";
import { api, errorText } from "@/lib/api";
import { useSession } from "@/lib/session";

/** Back link to the Settings list. */
export function BackToSettings() {
  const t = useTranslations("settings");
  return (
    <Link
      href="/settings"
      className="mb-4 inline-flex items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground [&_svg]:size-4"
    >
      <ArrowLeft aria-hidden />
      {t("title")}
    </Link>
  );
}

/**
 * Edits one part of the company settings. The whole settings document is sent back, so the server can
 * validate everything together (e.g. patrol early + grace < interval).
 */
export function SettingsEditor<T>({
  title,
  description,
  pick,
  merge,
  children,
}: {
  title: string;
  description?: string;
  pick: (s: TenantSettings) => T;
  merge: (s: TenantSettings, draft: T) => TenantSettings;
  children: (draft: T, setDraft: (v: T) => void, readOnly: boolean) => React.ReactNode;
}) {
  const t = useTranslations("common");
  const { session, reload, can } = useSession();
  const [draft, setDraft] = useState<T>(() => pick(session!.company.settings));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const readOnly =
    !can("company.write") || session?.company.status === "suspended" || !!session?.impersonation;

  async function save() {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      await api("/v1/company/settings", {
        method: "PUT",
        body: merge(session!.company.settings, draft),
      });
      await reload();
      setSaved(true);
    } catch (err) {
      setError(errorText(err, t("error"), t("offline")));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="max-w-2xl">
      <BackToSettings />
      <PageHeader
        title={title}
        description={description}
        action={
          readOnly ? null : (
            <Button icon={Save} loading={busy} onClick={() => void save()}>
              {t("save")}
            </Button>
          )
        }
      />
      <Card className="p-5 sm:p-6">
        <fieldset disabled={readOnly} className="contents">
          {children(
            draft,
            (v) => {
              setSaved(false);
              setDraft(v);
            },
            readOnly,
          )}
        </fieldset>
      </Card>
      <div className="mt-4 flex flex-col gap-3">
        <FormError message={error} />
        <FormSuccess message={saved ? t("saved") : null} />
      </div>
    </div>
  );
}
