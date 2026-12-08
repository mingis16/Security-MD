"use client";

import { Clock, Eye, PauseCircle, TriangleAlert, X } from "lucide-react";
import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { useSession } from "@/lib/session";
import { cn } from "@/lib/utils";

const BOX =
  "flex flex-wrap items-center gap-2 rounded-md border px-4 py-3 text-sm font-medium [&_svg]:size-5";
const WARN = "border-status-warn-border bg-status-warn-bg text-status-warn-fg";
const DANGER = "border-status-danger-border bg-status-danger-bg text-status-danger-fg";
const INFO = "border-primary/40 bg-primary/10 text-foreground";

const DAY = 86_400_000;

/**
 * Banners at the top of every office page (Phase 9):
 * - support view: who is looking, until when, and "End";
 * - paused: by the platform, or for an unpaid invoice (office read-only, guards keep working);
 * - payment late: when the office will become read-only;
 * - trial ending within 7 days.
 */
export function AccountBanners() {
  const t = useTranslations("accountBanners");
  const format = useFormatter();
  const { session, can } = useSession();
  const [ending, setEnding] = useState(false);
  if (!session) return null;
  const c = session.company;
  const b = c.billing;
  const billingLink = can("billing.read") ? (
    <Link href="/settings/billing" className="underline underline-offset-2">
      {t("seeBilling")}
    </Link>
  ) : null;
  const date = (iso: string) => format.dateTime(new Date(iso), { dateStyle: "medium" });
  const out: React.ReactNode[] = [];

  if (session.impersonation) {
    const imp = session.impersonation;
    out.push(
      <div key="imp" role="status" className={cn(BOX, INFO)}>
        <Eye aria-hidden />
        <span>
          {t("supportView", {
            name: imp.byName,
            time: format.dateTime(new Date(imp.expiresAt), { timeStyle: "short" }),
          })}
        </span>
        <span className="text-muted-foreground">· {imp.reason}</span>
        <Button
          size="sm"
          variant="secondary"
          icon={X}
          loading={ending}
          className="ml-auto"
          onClick={() => {
            setEnding(true);
            void api("/v1/auth/support-view/end", { method: "POST", body: {} })
              .catch(() => undefined)
              .then(() => window.location.assign("/login"));
          }}
        >
          {t("endSupportView")}
        </Button>
      </div>,
    );
  }

  if (c.status === "suspended") {
    out.push(
      <div key="paused" role="alert" className={cn(BOX, DANGER)}>
        <PauseCircle aria-hidden />
        <span>{c.suspendedFor === "nonpayment" ? t("pausedUnpaid") : t("pausedManual")}</span>
        {c.suspendedFor === "nonpayment" ? billingLink : null}
      </div>,
    );
  } else if (b?.owed) {
    out.push(
      <div key="owed" role="alert" className={cn(BOX, WARN)}>
        <TriangleAlert aria-hidden />
        <span>
          {b.owed.reason === "trial_ended"
            ? t("trialEnded", { date: date(b.owed.pauseOn) })
            : t("paymentLate", { date: date(b.owed.pauseOn) })}
        </span>
        {billingLink}
      </div>,
    );
  } else if (
    b?.plan.isTrial &&
    b.trialEndsAt &&
    new Date(b.trialEndsAt).getTime() - Date.now() < 7 * DAY
  ) {
    out.push(
      <div key="trial" role="status" className={cn(BOX, WARN)}>
        <Clock aria-hidden />
        <span>{t("trialEnding", { date: date(b.trialEndsAt) })}</span>
        {billingLink}
      </div>,
    );
  }

  if (!out.length) return null;
  return <div className="mb-6 flex flex-col gap-2">{out}</div>;
}
