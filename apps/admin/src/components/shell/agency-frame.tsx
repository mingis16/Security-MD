"use client";

import { LogOut, PauseCircle } from "lucide-react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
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
  if (!session) {
    return (
      <div className="flex flex-col gap-4" aria-busy>
        <Skeleton className="h-9 w-64" />
        <Skeleton className="h-32 w-full" />
      </div>
    );
  }
  return <>{children}</>;
}

/** The signed-in agency area: session + shell + "paused" banner. */
export function AgencyFrame({ children }: { children: React.ReactNode }) {
  return (
    <SessionProvider>
      <AppShell alertCount={0} headerRight={<UserMenu />} banner={<SuspendedBanner />}>
        <Gate>{children}</Gate>
      </AppShell>
    </SessionProvider>
  );
}
