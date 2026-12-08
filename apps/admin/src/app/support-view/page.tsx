"use client";

import { Eye } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { Card } from "@/components/ui/card";
import { FormError } from "@/components/ui/form-error";
import { api, ApiError, errorText } from "@/lib/api";

/**
 * Opened from the platform console's "View as company" link (new tab). The one-time code is in the
 * URL fragment (#…), which browsers never send to servers, so it can't leak into logs. It is swapped
 * for a read-only session cookie, then the office opens with the support-view banner (D-103).
 */
export default function SupportViewPage() {
  const t = useTranslations();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const code = window.location.hash.slice(1);
    // Remove the code from the address bar and history straight away.
    window.history.replaceState(null, "", window.location.pathname);
    if (!code) {
      setError(t("supportView.expired"));
      return;
    }
    api("/v1/auth/support-view", { method: "POST", body: { code } })
      .then(() => window.location.replace("/home"))
      .catch((err) =>
        setError(
          err instanceof ApiError && (err.status === 410 || err.status === 400)
            ? t("supportView.expired")
            : errorText(err, t("common.error"), t("common.offline")),
        ),
      );
  }, [t]);

  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center p-4">
      <Card className="flex flex-col gap-4 p-6">
        <div className="flex items-center gap-2 text-lg font-bold [&_svg]:size-6">
          <Eye className="text-primary" aria-hidden />
          {t("supportView.title")}
        </div>
        {error ? (
          <>
            <FormError message={error} />
            <Link href="/platform" className="text-sm text-primary underline">
              {t("supportView.backToConsole")}
            </Link>
          </>
        ) : (
          <p className="text-muted-foreground" aria-busy>
            {t("supportView.opening")}
          </p>
        )}
      </Card>
    </main>
  );
}
