"use client";

import { Download, Eraser, ShieldCheck } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/field";
import { FormError } from "@/components/ui/form-error";
import { api, ApiError, downloadFile, errorText } from "@/lib/api";

/**
 * Personal data on request (SPEC §16, DECISIONS D-119): download everything kept about one guard, or
 * erase it after they have left. Owners and admins only (`privacy.manage`). Erasing is for a guard who
 * is switched off and whose pay months are all closed; it cannot be undone.
 */
export function PrivacyCard({
  guard,
  onErased,
}: {
  guard: { id: string; fullName: string; badgeNumber: string; status: "active" | "disabled" };
  onErased: () => void;
}) {
  const t = useTranslations("staff.privacy");
  const tc = useTranslations("common");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"download" | "erase" | null>(null);
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [typed, setTyped] = useState("");

  async function download() {
    setError(null);
    setBusy("download");
    try {
      const safe = guard.badgeNumber.replace(/[^A-Za-z0-9_-]/g, "") || "guard";
      await downloadFile(`/v1/staff/${guard.id}/personal-data`, `personal-data-${safe}.json`);
    } catch (err) {
      setError(errorText(err, tc("error"), tc("offline")));
    } finally {
      setBusy(null);
    }
  }

  async function erase(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy("erase");
    try {
      await api(`/v1/staff/${guard.id}/erase`, {
        method: "POST",
        body: { reason, confirm: typed },
      });
      onErased();
    } catch (err) {
      // A refusal says why in plain words ("Switch this guard off first", "Close the pay for …").
      const why = err instanceof ApiError ? err.problem?.errors?.[0]?.message : undefined;
      setError(why ?? errorText(err, tc("error"), tc("offline")));
    } finally {
      setBusy(null);
    }
  }

  const switchedOff = guard.status === "disabled";
  const ready = reason.trim().length >= 10 && typed.trim() === guard.badgeNumber;

  return (
    <Card className="mt-6">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <ShieldCheck aria-hidden className="size-5" />
          {t("title")}
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <p className="text-sm text-muted-foreground">{t("body")}</p>
        <FormError message={error} />
        <div className="flex flex-wrap gap-2">
          <Button
            variant="secondary"
            icon={Download}
            loading={busy === "download"}
            onClick={() => void download()}
          >
            {t("download")}
          </Button>
          {switchedOff && !open ? (
            <Button variant="danger" icon={Eraser} onClick={() => setOpen(true)}>
              {t("erase")}
            </Button>
          ) : null}
        </div>
        {!switchedOff ? (
          <p className="text-sm text-muted-foreground">{t("eraseNeedsOff")}</p>
        ) : null}
        {open ? (
          <form
            onSubmit={(e) => void erase(e)}
            className="flex flex-col gap-3 rounded-md border border-status-danger p-4"
          >
            <p className="text-sm font-semibold">{t("eraseWarning", { name: guard.fullName })}</p>
            <ul className="list-disc pl-5 text-sm text-muted-foreground">
              <li>{t("eraseRemoves")}</li>
              <li>{t("eraseKeeps")}</li>
              <li>{t("eraseFinal")}</li>
            </ul>
            <Field label={t("reason")} hint={t("reasonHint")}>
              {({ inputId, describedBy }) => (
                <Input
                  id={inputId}
                  aria-describedby={describedBy}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  maxLength={300}
                />
              )}
            </Field>
            <Field label={t("typeBadge", { badge: guard.badgeNumber })}>
              {({ inputId }) => (
                <Input
                  id={inputId}
                  value={typed}
                  onChange={(e) => setTyped(e.target.value)}
                  autoComplete="off"
                />
              )}
            </Field>
            <div className="flex flex-wrap gap-2">
              <Button
                type="submit"
                variant="danger"
                icon={Eraser}
                disabled={!ready}
                loading={busy === "erase"}
              >
                {t("eraseNow")}
              </Button>
              <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
                {tc("cancel")}
              </Button>
            </div>
          </form>
        ) : null}
      </CardContent>
    </Card>
  );
}
