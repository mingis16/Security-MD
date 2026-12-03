"use client";

import { KeyRound, LogIn, Shield, ShieldCheck } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/field";
import { FormError } from "@/components/ui/form-error";
import { api, ApiError, errorText } from "@/lib/api";

type Step =
  | { kind: "password" }
  | { kind: "mfa_setup"; mfaToken: string; secret?: string; qrSvg?: string }
  | { kind: "mfa_verify"; mfaToken: string };

interface LoginReply {
  next: "done" | "mfa_setup" | "mfa_verify";
  mfaToken?: string;
}

const APP_NAME = process.env.NEXT_PUBLIC_APP_NAME ?? "GuardOps";

/**
 * Sign in → (first time) set up the authenticator app → or type the 6-number code.
 * `realm` switches between agency staff (/v1/auth) and platform staff (/v1/platform/auth).
 */
export function SignInFlow({ realm }: { realm: "tenant" | "platform" }) {
  const t = useTranslations();
  const router = useRouter();
  const params = useSearchParams();
  const base = realm === "platform" ? "/v1/platform/auth" : "/v1/auth";
  const home = realm === "platform" ? "/platform" : "/home";
  const next = params.get("next");
  const target = next && next.startsWith("/") && !next.startsWith("//") ? next : home;

  const [step, setStep] = useState<Step>({ kind: "password" });
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fail = (err: unknown) => {
    setError(errorText(err, t("common.error"), t("common.offline")));
    if (
      err instanceof ApiError &&
      err.status === 401 &&
      step.kind !== "password" &&
      err.code === "UNAUTHENTICATED"
    ) {
      setStep({ kind: "password" }); // the 5-minute MFA ticket ran out
    }
  };

  async function follow(reply: LoginReply) {
    if (reply.next === "done") {
      router.replace(target);
      return;
    }
    if (reply.next === "mfa_verify") {
      setStep({ kind: "mfa_verify", mfaToken: reply.mfaToken! });
      return;
    }
    const setup = await api<{ secret: string; qrSvg: string }>(`${base}/mfa/setup`, {
      method: "POST",
      body: { mfaToken: reply.mfaToken },
    });
    setStep({
      kind: "mfa_setup",
      mfaToken: reply.mfaToken!,
      secret: setup.secret,
      qrSvg: setup.qrSvg,
    });
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (step.kind === "password") {
        await follow(
          await api<LoginReply>(`${base}/login`, { method: "POST", body: { email, password } }),
        );
      } else {
        const path = step.kind === "mfa_setup" ? "mfa/confirm" : "mfa/verify";
        await follow(
          await api<LoginReply>(`${base}/${path}`, {
            method: "POST",
            body: { mfaToken: step.mfaToken, code },
          }),
        );
      }
    } catch (err) {
      fail(err);
      setCode("");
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
        <form onSubmit={onSubmit} className="flex flex-col gap-5" noValidate>
          {step.kind === "password" ? (
            <>
              <h1 className="text-2xl font-bold">
                {realm === "platform" ? t("auth.platformTitle") : t("auth.title")}
              </h1>
              <Field label={t("auth.email")}>
                {({ inputId }) => (
                  <Input
                    id={inputId}
                    type="email"
                    autoComplete="username"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                )}
              </Field>
              <Field label={t("auth.password")}>
                {({ inputId }) => (
                  <Input
                    id={inputId}
                    type="password"
                    autoComplete="current-password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                )}
              </Field>
            </>
          ) : (
            <>
              <h1 className="flex items-center gap-2 text-2xl font-bold [&_svg]:size-7">
                <ShieldCheck className="text-status-ok-fg" aria-hidden />
                {step.kind === "mfa_setup" ? t("auth.mfaSetupTitle") : t("auth.mfaVerifyTitle")}
              </h1>
              <p className="text-muted-foreground">
                {step.kind === "mfa_setup" ? t("auth.mfaSetupBody") : t("auth.mfaVerifyBody")}
              </p>
              {step.kind === "mfa_setup" && step.qrSvg ? (
                <div className="flex flex-col items-center gap-3">
                  {/* The QR is an SVG made by our API from the otpauth link — no third-party content. */}
                  <div
                    className="size-52 rounded-md bg-white p-2 [&_svg]:size-full"
                    role="img"
                    aria-label={t("auth.mfaSetupTitle")}
                    dangerouslySetInnerHTML={{ __html: step.qrSvg }}
                  />
                  <p className="text-sm text-muted-foreground">{t("auth.mfaCantScan")}</p>
                  <code className="select-all rounded bg-muted px-2 py-1 font-mono text-sm tracking-wider break-all">
                    {step.secret}
                  </code>
                </div>
              ) : null}
              <Field label={t("auth.code")}>
                {({ inputId }) => (
                  <Input
                    id={inputId}
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    pattern="[0-9]{6}"
                    maxLength={6}
                    autoFocus
                    className="text-center font-mono text-2xl tracking-[0.5em]"
                    value={code}
                    onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
                  />
                )}
              </Field>
            </>
          )}

          <FormError message={error} />

          <Button
            type="submit"
            size="lg"
            icon={step.kind === "password" ? LogIn : KeyRound}
            loading={busy}
            disabled={step.kind === "password" ? !email || !password : code.length !== 6}
          >
            {busy
              ? t("auth.signingIn")
              : step.kind === "password"
                ? t("auth.signIn")
                : t("auth.confirm")}
          </Button>
          {step.kind === "password" && realm === "tenant" ? (
            <p className="text-sm text-muted-foreground">{t("auth.forgot")}</p>
          ) : null}
        </form>
      </Card>
    </main>
  );
}
