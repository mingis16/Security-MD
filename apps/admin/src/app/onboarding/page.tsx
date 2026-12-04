"use client";

import { ONBOARDING_STEPS, type OnboardingStep } from "@guardops/shared";
import { ArrowLeft, ArrowRight, CircleCheck, House, Shield } from "lucide-react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import {
  CompanyForm,
  type CompanyDraft,
  PayForm,
  type PayDraft,
  RulesForm,
  type RulesDraft,
  StrictnessForm,
  WorkTypeForm,
} from "@/components/company/company-forms";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { FormError } from "@/components/ui/form-error";
import { Skeleton } from "@/components/ui/skeleton";
import { api, ApiError, errorText } from "@/lib/api";
import { type Company, SessionProvider, useSession } from "@/lib/session";

const APP_NAME = process.env.NEXT_PUBLIC_APP_NAME ?? "GuardOps";

interface Drafts {
  company: CompanyDraft;
  workTypes: Company["settings"]["workTypes"];
  strictness: Company["settings"]["strictness"];
  rules: RulesDraft;
  pay: PayDraft;
}

function draftsFrom(c: Company): Drafts {
  return {
    company: {
      name: c.name,
      country: c.country,
      timezone: c.timezone,
      currency: c.currency,
      locale: c.locale,
      primaryColor: c.branding.primaryColor,
    },
    workTypes: c.settings.workTypes,
    strictness: c.settings.strictness,
    rules: {
      shiftRules: c.settings.shiftRules,
      patrols: {
        enabled: c.settings.patrols.enabled,
        intervalMinutes: c.settings.patrols.intervalMinutes,
      },
    },
    pay: c.settings.pay,
  };
}

function bodyFor(step: OnboardingStep, d: Drafts): unknown {
  switch (step) {
    case "company": {
      const { primaryColor, ...rest } = d.company;
      return { ...rest, branding: { primaryColor } };
    }
    case "workType":
      return { workTypes: d.workTypes };
    case "strictness":
      return { strictness: d.strictness };
    case "rules":
      return d.rules;
    case "pay":
      return { pay: d.pay };
    case "done":
      return {};
  }
}

/** The 6-step onboarding wizard (spec §12.5). Each step saves on "Next", so nothing is lost. */
function Wizard() {
  const t = useTranslations();
  const router = useRouter();
  const { session, reload } = useSession();
  const [index, setIndex] = useState(0);
  const [drafts, setDrafts] = useState<Drafts | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!session || drafts) return;
    if (!session.permissions.includes("company.write")) {
      router.replace("/home");
      return;
    }
    setDrafts(draftsFrom(session.company));
    setIndex(session.company.onboardingCompleted ? 5 : Math.min(session.company.onboardingStep, 4));
  }, [session, drafts, router]);

  if (!session || !drafts) {
    return (
      <div className="flex flex-col gap-4">
        <Skeleton className="h-8 w-1/2" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  const step = ONBOARDING_STEPS[index]!;
  const total = ONBOARDING_STEPS.length;

  async function next() {
    setBusy(true);
    setError(null);
    setFieldErrors({});
    try {
      await api(`/v1/company/onboarding/${step}`, { method: "PUT", body: bodyFor(step, drafts!) });
      if (step === "pay") {
        await api("/v1/company/onboarding/done", { method: "PUT", body: {} });
        await reload();
      }
      setIndex((i) => Math.min(i + 1, total - 1));
      window.scrollTo({ top: 0 });
    } catch (err) {
      if (err instanceof ApiError) {
        // Field paths come back like "name" or "shiftRules.lateAfterMinutes".
        setFieldErrors(err.fieldErrors);
      }
      setError(errorText(err, t("common.error"), t("common.offline")));
    } finally {
      setBusy(false);
    }
  }

  const set =
    <K extends keyof Drafts>(k: K) =>
    (v: Drafts[K]) =>
      setDrafts((d) => (d ? { ...d, [k]: v } : d));

  return (
    <div className="flex flex-col gap-6">
      <div>
        <p className="text-sm font-semibold text-muted-foreground">
          {t("wizard.stepOf", { n: index + 1, total })}
        </p>
        <div
          className="mt-2 h-2 overflow-hidden rounded-full bg-muted"
          role="progressbar"
          aria-valuemin={1}
          aria-valuemax={total}
          aria-valuenow={index + 1}
        >
          <div
            className="h-full bg-primary transition-all"
            style={{ width: `${((index + 1) / total) * 100}%` }}
          />
        </div>
        <h1 className="mt-4 text-2xl font-bold sm:text-3xl">{t(`wizard.steps.${step}`)}</h1>
        {step !== "done" ? (
          <p className="mt-1 text-sm text-muted-foreground">{t("common.changeLater")}</p>
        ) : null}
      </div>

      <Card className="p-5 sm:p-6">
        {step === "company" ? (
          <CompanyForm value={drafts.company} onChange={set("company")} errors={fieldErrors} />
        ) : null}
        {step === "workType" ? (
          <WorkTypeForm value={drafts.workTypes} onChange={set("workTypes")} />
        ) : null}
        {step === "strictness" ? (
          <StrictnessForm value={drafts.strictness} onChange={set("strictness")} />
        ) : null}
        {step === "rules" ? <RulesForm value={drafts.rules} onChange={set("rules")} /> : null}
        {step === "pay" ? (
          <PayForm
            value={drafts.pay}
            onChange={set("pay")}
            currency={drafts.company.currency}
            locale={drafts.company.locale}
          />
        ) : null}
        {step === "done" ? (
          <div className="flex flex-col items-center gap-4 py-6 text-center">
            <CircleCheck className="size-16 text-status-ok-fg" aria-hidden />
            <h2 className="text-xl font-bold">{t("wizard.done.title")}</h2>
            <p className="max-w-sm text-muted-foreground">{t("wizard.done.body")}</p>
            <Button size="lg" icon={House} onClick={() => router.replace("/home")}>
              {t("wizard.done.go")}
            </Button>
          </div>
        ) : null}
      </Card>

      <FormError message={error} />

      {step !== "done" ? (
        <div className="flex justify-between gap-3">
          <Button
            variant="secondary"
            size="lg"
            icon={ArrowLeft}
            disabled={index === 0 || busy}
            onClick={() => setIndex((i) => Math.max(0, i - 1))}
          >
            {t("common.back")}
          </Button>
          <Button size="lg" onClick={() => void next()} loading={busy}>
            {t("common.next")}
            <ArrowRight aria-hidden />
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export default function OnboardingPage() {
  return (
    <SessionProvider requireOnboarded={false}>
      <main className="mx-auto flex min-h-dvh w-full max-w-2xl flex-col gap-6 p-4 py-8">
        <div className="flex items-center gap-2 text-xl font-bold [&_svg]:size-7">
          <Shield className="text-primary" aria-hidden />
          {APP_NAME}
        </div>
        <Wizard />
      </main>
    </SessionProvider>
  );
}
