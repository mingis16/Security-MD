"use client";

import { Mail } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { Card } from "@/components/ui/card";
import { FormError } from "@/components/ui/form-error";
import { api, errorText } from "@/lib/api";

/**
 * The contact's own switch for the morning report email (spec §12.3, DECISIONS D-121). The report
 * stays available in the portal either way.
 */
export function ReportEmailSwitch() {
  const t = useTranslations("portal.emails");
  const tc = useTranslations("common");
  const [state, setState] = useState<{ email: string | null; dailyReport: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<{ email: string | null; dailyReport: boolean }>("/v1/portal/emails")
      .then(setState)
      .catch((e) => setError(errorText(e, tc("error"), tc("offline"))));
  }, [tc]);

  async function change(on: boolean) {
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ dailyReport: boolean }>("/v1/portal/emails", {
        method: "PUT",
        body: { dailyReport: on },
      });
      setState((s) => (s ? { ...s, dailyReport: r.dailyReport } : s));
    } catch (e) {
      setError(errorText(e, tc("error"), tc("offline")));
    } finally {
      setBusy(false);
    }
  }

  if (!state && !error) return null;
  return (
    <Card className="mt-6 flex flex-col gap-2 p-4">
      <h2 className="flex items-center gap-2 font-semibold">
        <Mail className="size-5" aria-hidden />
        {t("title")}
      </h2>
      {state ? (
        <>
          <label className="flex items-center gap-3">
            <input
              type="checkbox"
              className="size-5"
              checked={state.dailyReport}
              disabled={busy}
              onChange={(e) => void change(e.target.checked)}
            />
            <span>{t("label", { email: state.email ?? "—" })}</span>
          </label>
          <p className="text-sm text-muted-foreground">
            {state.dailyReport ? t("onHint") : t("offHint")}
          </p>
        </>
      ) : null}
      <FormError message={error} />
    </Card>
  );
}
