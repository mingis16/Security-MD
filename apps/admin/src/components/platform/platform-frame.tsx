"use client";

import {
  Activity,
  Building2,
  Globe,
  Layers,
  LogOut,
  ReceiptText,
  Settings,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { FormError } from "@/components/ui/form-error";
import { Skeleton } from "@/components/ui/skeleton";
import { api, ApiError, errorText } from "@/lib/api";
import { cn } from "@/lib/utils";

export interface PlatformMe {
  user: { id: string; fullName: string; role: string };
  permissions: string[];
}

const Ctx = createContext<{ me: PlatformMe; can: (p: string) => boolean } | null>(null);

export function usePlatform() {
  const c = useContext(Ctx);
  if (!c) throw new Error("usePlatform outside PlatformFrame");
  return c;
}

type NavKey = "companies" | "invoices" | "plans" | "health" | "settings";

const NAV: { href: string; key: NavKey; icon: LucideIcon; perm?: string }[] = [
  { href: "/platform", key: "companies", icon: Building2 },
  { href: "/platform/invoices", key: "invoices", icon: ReceiptText, perm: "platform.billing.read" },
  { href: "/platform/plans", key: "plans", icon: Layers, perm: "platform.billing.read" },
  { href: "/platform/health", key: "health", icon: Activity, perm: "platform.health.read" },
  { href: "/platform/settings", key: "settings", icon: Settings, perm: "platform.billing.read" },
];

/** Platform console frame (spec §12.4): signed-in check, the console menu and sign out. */
export function PlatformFrame({ children }: { children: React.ReactNode }) {
  const t = useTranslations();
  const router = useRouter();
  const pathname = usePathname();
  const [me, setMe] = useState<PlatformMe | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<PlatformMe>("/v1/platform/auth/me")
      .then(setMe)
      .catch((err) => {
        if (err instanceof ApiError && err.status === 401) router.replace("/platform/login");
        else setError(errorText(err, t("common.error"), t("common.offline")));
      });
  }, [router, t]);

  const can = useCallback((p: string) => !!me?.permissions.includes(p), [me]);

  return (
    <main className="mx-auto w-full max-w-6xl p-4 lg:p-8">
      <header className="mb-4 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-lg font-bold [&_svg]:size-6">
          <Globe className="text-primary" aria-hidden />
          {process.env.NEXT_PUBLIC_APP_NAME ?? "GuardOps"} · Platform
        </div>
        {me ? (
          <div className="flex items-center gap-2 text-sm">
            <span className="hidden sm:inline">{me.user.fullName}</span>
            <Button
              variant="ghost"
              size="sm"
              icon={LogOut}
              onClick={() =>
                void api("/v1/platform/auth/logout", { method: "POST", body: {} })
                  .catch(() => undefined)
                  .then(() => router.replace("/platform/login"))
              }
            >
              {t("common.signOut")}
            </Button>
          </div>
        ) : null}
      </header>
      <nav aria-label={t("console.menu")} className="mb-6 flex gap-1 overflow-x-auto border-b">
        {NAV.filter((n) => !n.perm || can(n.perm)).map((n) => {
          const active =
            n.href === "/platform"
              ? pathname === "/platform" || pathname.startsWith("/platform/companies")
              : pathname.startsWith(n.href);
          return (
            <Link
              key={n.href}
              href={n.href}
              aria-current={active ? "page" : undefined}
              className={cn(
                "-mb-px flex h-11 items-center gap-2 whitespace-nowrap border-b-2 px-3 text-sm font-medium [&_svg]:size-4",
                active
                  ? "border-primary text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              <n.icon aria-hidden />
              {t(`console.nav.${n.key}`)}
            </Link>
          );
        })}
      </nav>
      <FormError message={error} />
      {me ? (
        <Ctx.Provider value={{ me, can }}>{children}</Ctx.Provider>
      ) : error ? null : (
        <div className="flex flex-col gap-3" aria-busy>
          <Skeleton className="h-9 w-64" />
          <Skeleton className="h-40 w-full" />
        </div>
      )}
    </main>
  );
}
