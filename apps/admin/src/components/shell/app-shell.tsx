"use client";

import { Menu, Moon, Search, Shield, Sun, X } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { useTheme } from "next-themes";
import { useState } from "react";
import { cn } from "@/lib/utils";
import { NAV_GROUPS } from "./nav";

const APP_NAME = process.env.NEXT_PUBLIC_APP_NAME ?? "GuardOps";

interface NavProps {
  onNavigate?: () => void;
  alertCount: number;
  /** Clock-ins and photos waiting in "Needs checking". */
  checkingCount: number;
  /** Menu items this person can't use (hiding is a convenience; the API is the gate). */
  hidden: readonly string[];
}

function NavLinks({ onNavigate, alertCount, checkingCount, hidden }: NavProps) {
  const t = useTranslations("admin.nav");
  const pathname = usePathname();
  return (
    <nav className="flex flex-col gap-6" aria-label="Main">
      {NAV_GROUPS.map(({ group, items }, i) => (
        <div key={group ?? `g${i}`} className="flex flex-col gap-1">
          {group ? (
            <p className="px-3 pb-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              {t(group)}
            </p>
          ) : null}
          {items
            .filter((i) => !hidden.includes(i.key))
            .map(({ key, href, icon: Icon }) => {
              const active = pathname === href || pathname.startsWith(`${href}/`);
              return (
                <Link
                  key={key}
                  href={href}
                  onClick={onNavigate}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "flex h-10 items-center gap-3 rounded-md px-3 text-sm font-medium transition-colors [&_svg]:size-5",
                    active
                      ? "bg-primary text-primary-foreground"
                      : "text-foreground hover:bg-muted",
                  )}
                >
                  <Icon aria-hidden />
                  <span className="flex-1">{t(key)}</span>
                  {key === "alerts" && alertCount > 0 ? (
                    <span className="rounded-full bg-status-danger px-2 py-0.5 text-xs font-bold text-status-danger-on tabular-nums">
                      {alertCount}
                    </span>
                  ) : null}
                  {key === "checking" && checkingCount > 0 ? (
                    <span className="rounded-full bg-status-warn px-2 py-0.5 text-xs font-bold text-status-warn-on tabular-nums">
                      {checkingCount > 99 ? "99+" : checkingCount}
                    </span>
                  ) : null}
                </Link>
              );
            })}
        </div>
      ))}
    </nav>
  );
}

function ThemeToggle() {
  const t = useTranslations("shell");
  const { resolvedTheme, setTheme } = useTheme();
  return (
    <button
      type="button"
      aria-label={t("theme")}
      onClick={() => setTheme(resolvedTheme === "dark" ? "light" : "dark")}
      className="inline-flex size-10 items-center justify-center rounded-md hover:bg-muted [&_svg]:size-5"
    >
      <Sun className="dark:hidden" aria-hidden />
      <Moon className="hidden dark:block" aria-hidden />
    </button>
  );
}

/** Agency admin layout (§5.3): grouped icon+label sidebar on desktop; top bar + bottom nav on phones. */
export function AppShell({
  children,
  alertCount = 0,
  checkingCount = 0,
  hidden = [],
  headerRight,
  banner,
}: {
  children: React.ReactNode;
  alertCount?: number;
  checkingCount?: number;
  hidden?: readonly string[];
  headerRight?: React.ReactNode;
  banner?: React.ReactNode;
}) {
  const t = useTranslations();
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const mobileItems = NAV_GROUPS.flatMap((g) => g.items).filter((i) => i.mobile);

  return (
    <div className="min-h-dvh lg:grid lg:grid-cols-[256px_1fr]">
      {/* Desktop sidebar */}
      <aside className="sticky top-0 hidden h-dvh flex-col gap-6 overflow-y-auto border-r bg-card p-4 lg:flex">
        <Link
          href="/home"
          className="flex items-center gap-2 px-3 py-2 text-lg font-bold [&_svg]:size-6"
        >
          <Shield className="text-primary" aria-hidden />
          {APP_NAME}
        </Link>
        <NavLinks alertCount={alertCount} checkingCount={checkingCount} hidden={hidden} />
      </aside>

      {/* Mobile drawer */}
      {open ? (
        <div className="fixed inset-0 z-40 lg:hidden" role="dialog" aria-modal="true">
          <button
            aria-label="Close"
            className="absolute inset-0 bg-black/40"
            onClick={() => setOpen(false)}
          />
          <div className="absolute inset-y-0 left-0 w-72 overflow-y-auto bg-card p-4 shadow-xl">
            <div className="mb-4 flex items-center justify-between">
              <span className="text-lg font-bold">{APP_NAME}</span>
              <button
                aria-label="Close"
                onClick={() => setOpen(false)}
                className="size-10 [&_svg]:mx-auto"
              >
                <X aria-hidden />
              </button>
            </div>
            <NavLinks
              onNavigate={() => setOpen(false)}
              alertCount={alertCount}
              checkingCount={checkingCount}
              hidden={hidden}
            />
          </div>
        </div>
      ) : null}

      <div className="flex min-w-0 flex-col pb-20 lg:pb-0">
        <header className="sticky top-0 z-30 flex h-16 items-center gap-3 border-b bg-card/95 px-4 backdrop-blur lg:px-8">
          <button
            type="button"
            className="inline-flex size-10 items-center justify-center rounded-md hover:bg-muted lg:hidden [&_svg]:size-6"
            aria-label={t("shell.openMenu")}
            onClick={() => setOpen(true)}
          >
            <Menu aria-hidden />
          </button>
          <button
            type="button"
            className="flex h-10 flex-1 items-center gap-2 rounded-md border bg-background px-3 text-left text-sm text-muted-foreground sm:max-w-md [&_svg]:size-4"
          >
            <Search aria-hidden />
            <span className="flex-1 truncate">{t("shell.search")}</span>
            <kbd className="hidden rounded border px-1.5 text-xs sm:inline">Ctrl K</kbd>
          </button>
          <ThemeToggle />
          {headerRight}
        </header>
        <main className="mx-auto w-full max-w-7xl flex-1 p-4 lg:p-8">
          {banner}
          {children}
        </main>
      </div>

      {/* Phone bottom navigation (supervisors work from phones) */}
      <nav
        aria-label="Quick"
        className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-4 border-t bg-card pb-[env(safe-area-inset-bottom)] lg:hidden"
      >
        {mobileItems.map(({ key, href, icon: Icon }) => {
          const active = pathname === href;
          return (
            <Link
              key={key}
              href={href}
              aria-current={active ? "page" : undefined}
              className={cn(
                "flex h-16 flex-col items-center justify-center gap-1 text-xs font-medium [&_svg]:size-6",
                active ? "text-primary" : "text-muted-foreground",
              )}
            >
              <Icon aria-hidden />
              {t(`admin.nav.${key}`)}
            </Link>
          );
        })}
      </nav>
    </div>
  );
}
