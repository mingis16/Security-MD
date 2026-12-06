"use client";

import type { LiveSummary } from "@guardops/shared";
import { Bell, Clock, Route, ShieldCheck, UserRoundX, UserX } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { StatCard } from "@/components/ui/card";
import { api } from "@/lib/api";

const REFRESH_MS = 30_000;

/** The Home numbers (spec §5.3), from /v1/live/summary; refreshed every 30 s. "—" until loaded. */
export function LiveNumbers() {
  const t = useTranslations("admin.cards");
  const [s, setS] = useState<LiveSummary | null>(null);

  useEffect(() => {
    let alive = true;
    const read = () =>
      api<LiveSummary>("/v1/live/summary")
        .then((v) => alive && setS(v))
        .catch(() => undefined); // keep the last numbers; the page still works
    void read();
    const id = setInterval(() => void read(), REFRESH_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);

  const n = (v: number | undefined) => (v === undefined ? "—" : String(v));
  return (
    <div
      className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-6"
      data-testid="live-numbers"
    >
      <StatCard
        icon={ShieldCheck}
        label={t("onDutyNow")}
        value={n(s?.onDuty)}
        status="ok"
        hint={s ? t("ofExpected", { count: s.expectedToday }) : undefined}
      />
      <StatCard
        icon={Clock}
        label={t("late")}
        value={n(s?.late)}
        status={s?.late ? "warn" : "idle"}
      />
      <StatCard
        icon={UserRoundX}
        label={t("absent")}
        value={n(s?.absent)}
        status={s?.absent ? "danger" : "idle"}
      />
      <StatCard
        icon={UserX}
        label={t("leftSite")}
        value={n(s?.leftSite)}
        status={s?.leftSite ? "danger" : "idle"}
        hint={s?.trackingLost ? `${t("trackingLost")}: ${s.trackingLost}` : undefined}
      />
      <StatCard
        icon={Route}
        label={t("patrolsDoneToday")}
        value={s?.patrolPercent === null || s === null ? "—" : `${s.patrolPercent}%`}
        status={s?.patrolPercent == null ? "idle" : s.patrolPercent >= 90 ? "ok" : "warn"}
      />
      <StatCard
        icon={Bell}
        label={t("openAlerts")}
        value={n(s?.openAlerts)}
        status={s?.openAlerts ? "danger" : "idle"}
      />
    </div>
  );
}
