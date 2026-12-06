"use client";

import {
  Bell,
  Building2,
  CalendarClock,
  ChevronRight,
  Fingerprint,
  Footprints,
  History,
  Megaphone,
  PartyPopper,
  Users,
  Wallet,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { Card } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { StatusChip } from "@/components/ui/status-chip";
import { useSession } from "@/lib/session";

/** Settings shells (spec §12.2): editable versions of the wizard, users & roles, and the activity log. */
export default function SettingsPage() {
  const t = useTranslations("settings");
  const { can } = useSession();
  const items: { href: string; icon: LucideIcon; title: string; body: string; show: boolean }[] = [
    {
      href: "/settings/company",
      icon: Building2,
      title: t("company"),
      body: t("companyBody"),
      show: can("company.read"),
    },
    {
      href: "/settings/shifts",
      icon: CalendarClock,
      title: t("shifts"),
      body: t("shiftsBody"),
      show: can("company.read"),
    },
    {
      href: "/settings/patrols",
      icon: Footprints,
      title: t("patrols"),
      body: t("patrolsBody"),
      show: can("company.read"),
    },
    {
      href: "/settings/attendance",
      icon: Fingerprint,
      title: t("attendance"),
      body: t("attendanceBody"),
      show: can("company.read"),
    },
    {
      href: "/settings/alerts",
      icon: Megaphone,
      title: t("alerts"),
      body: t("alertsBody"),
      show: can("company.read"),
    },
    {
      href: "/settings/notifications",
      icon: Bell,
      title: t("notifications"),
      body: t("notificationsBody"),
      show: true,
    },
    {
      href: "/settings/pay",
      icon: Wallet,
      title: t("pay"),
      body: t("payBody"),
      show: can("pay.read"),
    },
    {
      href: "/settings/users",
      icon: Users,
      title: t("users"),
      body: t("usersBody"),
      show: can("users.read"),
    },
    {
      href: "/settings/audit",
      icon: History,
      title: t("audit"),
      body: t("auditBody"),
      show: can("audit.read"),
    },
  ];
  const later: { icon: LucideIcon; title: string }[] = [
    { icon: PartyPopper, title: t("holidays") },
  ];
  return (
    <>
      <PageHeader title={t("title")} description={t("body")} />
      <div className="grid gap-3 sm:grid-cols-2">
        {items
          .filter((i) => i.show)
          .map(({ href, icon: Icon, title, body }) => (
            <Link key={href} href={href} className="group">
              <Card className="flex h-full items-center gap-4 p-5 transition-colors group-hover:bg-muted">
                <span className="inline-flex size-12 shrink-0 items-center justify-center rounded-md bg-muted text-primary [&_svg]:size-6">
                  <Icon aria-hidden />
                </span>
                <span className="flex-1">
                  <span className="block font-semibold">{title}</span>
                  <span className="block text-sm text-muted-foreground">{body}</span>
                </span>
                <ChevronRight className="size-5 text-muted-foreground" aria-hidden />
              </Card>
            </Link>
          ))}
        {later.map(({ icon: Icon, title }) => (
          <Card key={title} className="flex items-center gap-4 p-5 opacity-80" data-stub>
            <span className="inline-flex size-12 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground [&_svg]:size-6">
              <Icon aria-hidden />
            </span>
            <span className="flex-1 font-semibold">{title}</span>
            <StatusChip status="idle" size="sm" label={t("comingPhase")} />
          </Card>
        ))}
      </div>
    </>
  );
}
