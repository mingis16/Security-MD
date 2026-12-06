"use client";

import { LogOut, Shield } from "lucide-react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { SessionProvider, useSession } from "@/lib/session";

function Top() {
  const t = useTranslations("common");
  const { session, signOut } = useSession();
  return (
    <header className="sticky top-0 z-20 flex items-center gap-3 border-b bg-card px-4 py-3">
      <Shield className="size-6 text-primary" aria-hidden />
      <span className="flex-1 font-semibold">{session?.company.name ?? ""}</span>
      {session ? (
        <span className="hidden text-sm text-muted-foreground sm:inline">
          {session.user.fullName}
        </span>
      ) : null}
      <Button variant="ghost" size="sm" icon={LogOut} onClick={() => void signOut()}>
        <span className="hidden sm:inline">{t("signOut")}</span>
      </Button>
    </header>
  );
}

function Body({ children }: { children: React.ReactNode }) {
  const { session } = useSession();
  return (
    <main className="mx-auto w-full max-w-5xl p-4 sm:p-6">
      {session ? (
        children
      ) : (
        <div className="flex flex-col gap-4" aria-busy>
          <Skeleton className="h-9 w-64" />
          <Skeleton className="h-32 w-full" />
        </div>
      )}
    </main>
  );
}

/** The client portal frame (spec §12.3): a plain header, no agency menu. */
export function ClientFrame({ children }: { children: React.ReactNode }) {
  return (
    <SessionProvider>
      <div className="min-h-dvh bg-background">
        <Top />
        <Body>{children}</Body>
      </div>
    </SessionProvider>
  );
}
