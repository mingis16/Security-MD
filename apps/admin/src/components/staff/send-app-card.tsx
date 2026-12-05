"use client";

import { MessageCircle, MessageSquare, Send } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { FormError } from "@/components/ui/form-error";
import { api, errorText } from "@/lib/api";

/**
 * Where guards download the app. STUB until there is a store listing / hosted APK
 * (set NEXT_PUBLIC_GUARD_APP_URL to the EAS build link — see RUNBOOK).
 */
export const GUARD_APP_URL =
  process.env.NEXT_PUBLIC_GUARD_APP_URL ?? "https://example.com/guard-app (STUB)";

/** Shows the 8 digits as "1234 5678" so they are easy to read out and type. */
export const spacedCode = (code: string) => code.replace(/(\d{4})(\d{4})/, "$1 $2");

/** "Send app to guard" (spec §18 Phase 3): make a one-time activation code and share it. */
export function SendAppCard({
  guardId,
  guardName,
  phone,
}: {
  guardId: string;
  guardName: string;
  phone: string | null;
}) {
  const t = useTranslations("staff.sendApp");
  const tc = useTranslations("common");
  const format = useFormatter();
  const [code, setCode] = useState<{ code: string; expiresAt: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function make() {
    setBusy(true);
    setError(null);
    try {
      setCode(
        await api<{ code: string; expiresAt: string }>(`/v1/staff/${guardId}/activation-code`, {
          method: "POST",
        }),
      );
    } catch (err) {
      setError(errorText(err, tc("error"), tc("offline")));
    } finally {
      setBusy(false);
    }
  }

  // Plain words, works in SMS and WhatsApp.
  const text = code
    ? t("message", { name: guardName, code: spacedCode(code.code), url: GUARD_APP_URL })
    : "";
  const digits = phone?.replace(/[^\d]/g, "") ?? "";
  return (
    <Card className="mb-4">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Send aria-hidden className="size-5" />
          {t("title")}
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <p className="text-sm text-muted-foreground">{t("body")}</p>
        <FormError message={error} />
        {code ? (
          <>
            <p
              className="text-center font-mono text-4xl font-bold tracking-widest tabular-nums"
              aria-label={t("codeLabel")}
              data-testid="activation-code"
            >
              {spacedCode(code.code)}
            </p>
            <p className="text-center text-sm text-muted-foreground">
              {t("expires", { when: format.relativeTime(new Date(code.expiresAt)) })}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button asChild>
                <a
                  href={`https://wa.me/${digits}?text=${encodeURIComponent(text)}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  <MessageCircle aria-hidden />
                  {t("whatsapp")}
                </a>
              </Button>
              <Button asChild variant="secondary">
                <a href={`sms:${phone ?? ""}?body=${encodeURIComponent(text)}`}>
                  <MessageSquare aria-hidden />
                  {t("sms")}
                </a>
              </Button>
              <Button variant="ghost" loading={busy} onClick={() => void make()}>
                {t("newCode")}
              </Button>
            </div>
          </>
        ) : (
          <div>
            <Button icon={Send} loading={busy} onClick={() => void make()}>
              {t("make")}
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
