"use client";

import {
  CalendarDays,
  CircleCheck,
  Circle,
  MapPin,
  Smartphone,
  UserPlus,
  Users,
} from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";

const STEPS = [
  { key: "sites", icon: MapPin, href: "/sites" },
  { key: "staff", icon: Users, href: "/staff" },
  { key: "schedule", icon: CalendarDays, href: "/schedule" },
  { key: "supervisors", icon: UserPlus, href: "/settings/users" },
  { key: "app", icon: Smartphone, href: "/staff" },
] as const;

type Setup = Record<(typeof STEPS)[number]["key"], boolean>;

/**
 * New-agency setup checklist with progress (§5.3), from the company's real data (Phase 7). Hidden
 * once everything is done.
 */
export function SetupChecklist() {
  const t = useTranslations("setup");
  const [s, setS] = useState<Setup | null>(null);
  useEffect(() => {
    api<Setup>("/v1/company/setup")
      .then(setS)
      .catch(() => undefined);
  }, []);
  if (!s) return null;
  const done = STEPS.filter((x) => s[x.key]).length;
  if (done === STEPS.length) return null;
  const pct = Math.round((done / STEPS.length) * 100);
  return (
    <Card data-testid="setup-checklist">
      <CardHeader>
        <CardTitle>{t("title")}</CardTitle>
        <p className="text-sm text-muted-foreground">
          {t("progress", { done, total: STEPS.length })}
        </p>
        <div
          className="mt-2 h-2 overflow-hidden rounded-full bg-muted"
          role="progressbar"
          aria-valuenow={pct}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div className="h-full bg-status-ok transition-all" style={{ width: `${pct}%` }} />
        </div>
      </CardHeader>
      <CardContent>
        <ol className="flex flex-col gap-1">
          {STEPS.map(({ key, icon: Icon, href }, i) => {
            const isDone = s[key];
            return (
              <li key={key}>
                <Link
                  href={href}
                  className={cn(
                    "flex h-12 items-center gap-3 rounded-md px-3 [&_svg]:size-5",
                    isDone ? "text-muted-foreground line-through" : "hover:bg-muted",
                  )}
                >
                  {isDone ? (
                    <CircleCheck className="text-status-ok-fg" aria-hidden />
                  ) : (
                    <Circle aria-hidden />
                  )}
                  <span className="font-semibold tabular-nums">{i + 1}.</span>
                  <Icon className="text-muted-foreground" aria-hidden />
                  <span className="font-medium">{t(key)}</span>
                </Link>
              </li>
            );
          })}
        </ol>
      </CardContent>
    </Card>
  );
}
