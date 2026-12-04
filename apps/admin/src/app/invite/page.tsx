"use client";

import { Password, type Role } from "@guardops/shared";
import { CircleCheck, LogIn, Shield, UserPlus } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/field";
import { FormError } from "@/components/ui/form-error";
import { Skeleton } from "@/components/ui/skeleton";
import { api, ApiError, errorText } from "@/lib/api";

interface Preview {
  companyName: string;
  email: string;
  fullName: string;
  role: Role;
}

const APP_NAME = process.env.NEXT_PUBLIC_APP_NAME ?? "GuardOps";

/**
 * Accept an invitation. The token is in the URL fragment (#…), which browsers never send to servers,
 * so it can't leak into logs (DECISIONS D-017).
 */
export default function InvitePage() {
  const t = useTranslations();
  const [token, setToken] = useState<string | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [expired, setExpired] = useState(false);
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  useEffect(() => {
    const tk = window.location.hash.slice(1);
    setToken(tk);
    if (!tk) {
      setExpired(true);
      return;
    }
    api<Preview>("/v1/invitations/preview", { method: "POST", body: { token: tk } })
      .then((p) => {
        setPreview(p);
        setName(p.fullName);
      })
      .catch((err) => {
        if (err instanceof ApiError && (err.status === 410 || err.status === 400)) setExpired(true);
        else setError(errorText(err, t("common.error"), t("common.offline")));
      });
  }, [t]);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    const check = Password.safeParse(password);
    setFieldError(check.success ? null : (check.error.issues[0]?.message ?? null));
    if (!check.success || !token) return;
    setBusy(true);
    setError(null);
    try {
      await api("/v1/invitations/accept", {
        method: "POST",
        body: { token, fullName: name, password },
      });
      setDone(true);
      window.history.replaceState(null, "", "/invite"); // the link is used up; drop it from the address bar
    } catch (err) {
      if (err instanceof ApiError && err.status === 410) setExpired(true);
      else setError(errorText(err, t("common.error"), t("common.offline")));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-6 p-4">
      <div className="flex items-center gap-2 text-2xl font-bold [&_svg]:size-8">
        <Shield className="text-primary" aria-hidden />
        {APP_NAME}
      </div>
      <Card className="p-6">
        {expired ? (
          <p className="text-lg">{t("invite.expired")}</p>
        ) : done ? (
          <div className="flex flex-col gap-4">
            <p className="flex items-center gap-2 text-lg font-semibold text-status-ok-fg [&_svg]:size-6">
              <CircleCheck aria-hidden />
              {t("invite.joined")}
            </p>
            <Button asChild size="lg">
              <Link href="/login">
                <LogIn aria-hidden />
                {t("invite.goSignIn")}
              </Link>
            </Button>
          </div>
        ) : !preview ? (
          <div className="flex flex-col gap-3">
            <Skeleton className="h-8 w-2/3" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-11 w-full" />
            <FormError message={error} />
          </div>
        ) : (
          <form onSubmit={onSubmit} className="flex flex-col gap-5" noValidate>
            <div>
              <h1 className="text-2xl font-bold">
                {t("invite.title", { company: preview.companyName })}
              </h1>
              <p className="mt-1 text-muted-foreground">
                {t("invite.body", { role: t(`roles.${preview.role}`) })}
              </p>
              <p className="mt-1 text-sm text-muted-foreground">{preview.email}</p>
            </div>
            <Field label={t("invite.name")}>
              {({ inputId }) => (
                <Input
                  id={inputId}
                  autoComplete="name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              )}
            </Field>
            <Field
              label={t("invite.password")}
              hint={t("invite.passwordHint")}
              error={fieldError ?? undefined}
            >
              {({ inputId, describedBy, invalid }) => (
                <Input
                  id={inputId}
                  type="password"
                  autoComplete="new-password"
                  aria-describedby={describedBy}
                  aria-invalid={invalid || undefined}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              )}
            </Field>
            <FormError message={error} />
            <Button
              type="submit"
              size="lg"
              icon={UserPlus}
              loading={busy}
              disabled={name.trim().length < 2 || !password}
            >
              {t("invite.join")}
            </Button>
          </form>
        )}
      </Card>
    </main>
  );
}
