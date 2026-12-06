"use client";

import { LogOut, PauseCircle } from "lucide-react";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "@/lib/api";
import { SessionProvider, useSession } from "@/lib/session";
import { AppShell } from "./app-shell";

function UserMenu() {
  const t = useTranslations();
  const { session, signOut } = useSession();
  if (!session) return null;
  return (
    <div className="flex items-center gap-2">
      <div className="hidden text-right text-sm leading-tight md:block">
        <p className="font-semibold">{session.user.fullName}</p>
        <p className="text-muted-foreground">
          {t(`roles.${session.user.role}`)} · {session.company.name}
        </p>
      </div>
      <Button variant="ghost" size="sm" icon={LogOut} onClick={() => void signOut()}>
        <span className="hidden sm:inline">{t("common.signOut")}</span>
      </Button>
    </div>
  );
}

function SuspendedBanner() {
  const t = useTranslations("common");
  const { session } = useSession();
  if (session?.company.status !== "suspended") return null;
  return (
    <div
      role="alert"
      className="mb-6 flex items-center gap-2 rounded-md border border-status-warn-border bg-status-warn-bg px-4 py-3 text-sm font-medium text-status-warn-fg [&_svg]:size-5"
    >
      <PauseCircle aria-hidden />
      {t("readOnly")}
    </div>
  );
}

function Gate({ children }: { children: React.ReactNode }) {
  const { session } = useSession();
  const router = useRouter();
  // Client contacts have their own read-only portal (spec §12.3).
  const client = session?.user.role === "CLIENT_VIEWER";
  useEffect(() => {
    if (client) router.replace("/portal");
  }, [client, router]);
  if (!session || client) {
    return (
      <div className="flex flex-col gap-4" aria-busy>
        <Skeleton className="h-9 w-64" />
        <Skeleton className="h-32 w-full" />
      </div>
    );
  }
  return <>{children}</>;
}

const CHECKING_REFRESH_MS = 60_000;
const ALERTS_REFRESH_MS = 30_000;

/** Shell with the "Needs checking" count (refreshed every minute) and role-based menu items. */
function Shell({ children }: { children: React.ReactNode }) {
  const { session, can } = useSession();
  const reviewer = !!session && can("attendance.review");
  const [checking, setChecking] = useState(0);
  useEffect(() => {
    if (!reviewer) return;
    let stop = false;
    const tick = () =>
      api<{ events: number; referencePhotos: number }>("/v1/review-queue/count")
        .then((c) => !stop && setChecking(c.events + c.referencePhotos))
        .catch(() => undefined);
    void tick();
    const id = setInterval(() => void tick(), CHECKING_REFRESH_MS);
    const onChange = () => void tick();
    window.addEventListener("guardops:checking-changed", onChange);
    return () => {
      stop = true;
      clearInterval(id);
      window.removeEventListener("guardops:checking-changed", onChange);
    };
  }, [reviewer]);
  // Active alerts for the menu badge (Phase 7). The Alerts page fires "guardops:alerts-changed".
  const watcher = !!session && can("live.view");
  const [alerts, setAlerts] = useState(0);
  useEffect(() => {
    if (!watcher) return;
    let stop = false;
    const tick = () =>
      api<{ active: number; emergency: number }>("/v1/alerts/counts")
        .then((c) => !stop && setAlerts(c.active))
        .catch(() => undefined);
    void tick();
    const id = setInterval(() => void tick(), ALERTS_REFRESH_MS);
    const onChange = () => void tick();
    window.addEventListener("guardops:alerts-changed", onChange);
    return () => {
      stop = true;
      clearInterval(id);
      window.removeEventListener("guardops:alerts-changed", onChange);
    };
  }, [watcher]);
  return (
    <AppShell
      alertCount={alerts}
      checkingCount={checking}
      hidden={
        session
          ? [
              ...(reviewer ? [] : ["checking"]),
              ...(can("pay.read") ? [] : ["pay"]),
              ...(can("reports.read") ? [] : ["reports"]),
            ]
          : []
      }
      headerRight={<UserMenu />}
      banner={<SuspendedBanner />}
    >
      <Gate>{children}</Gate>
    </AppShell>
  );
}

/** The signed-in agency area: session + shell + "paused" banner. */
export function AgencyFrame({ children }: { children: React.ReactNode }) {
  return (
    <SessionProvider>
      <Shell>{children}</Shell>
    </SessionProvider>
  );
}
