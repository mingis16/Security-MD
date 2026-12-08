"use client";

import { Activity, MapPin, MessageSquare, OctagonAlert, RefreshCw } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle, StatCard } from "@/components/ui/card";
import { FormError } from "@/components/ui/form-error";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { api, errorText } from "@/lib/api";

interface Health {
  at: string;
  minutes: { minute: string; locationPings: number; requests: number; errors: number }[];
  pingStream: { length: number | null; dead: number | null };
  queues: Record<string, Record<string, number>> | null;
  messages: {
    thisMonthByChannel: { channel: string; n: number }[];
    topCompanies: { id: string; name: string; used: number; quota: number }[];
    failedLast24h: number;
  };
}

const REFRESH_MS = 30_000;

/** A row of bars, one per minute (oldest left). Text totals sit next to it for screen readers. */
function Bars({ values, label, danger }: { values: number[]; label: string; danger?: boolean }) {
  const max = Math.max(1, ...values);
  return (
    <div>
      <p className="mb-1 text-sm font-medium">{label}</p>
      <div className="flex h-16 items-end gap-px" aria-hidden>
        {values.map((v, i) => (
          <div
            key={i}
            className={danger ? "flex-1 bg-status-danger" : "flex-1 bg-primary"}
            style={{ height: `${Math.max(v ? 4 : 0, (v / max) * 100)}%` }}
          />
        ))}
      </div>
    </div>
  );
}

/** Platform console → Health: the last hour of traffic, the ping pipeline, queues and message spend. */
export default function PlatformHealthPage() {
  const t = useTranslations();
  const format = useFormatter();
  const [h, setH] = useState<Health | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setH(await api<Health>("/v1/platform/health"));
      setError(null);
    } catch (err) {
      setError(errorText(err, t("common.error"), t("common.offline")));
    }
  }, [t]);

  useEffect(() => {
    void load();
    const id = setInterval(() => void load(), REFRESH_MS);
    return () => clearInterval(id);
  }, [load]);

  const sum = (k: "requests" | "errors" | "locationPings") =>
    h?.minutes.reduce((n, m) => n + m[k], 0) ?? 0;
  const requests = sum("requests");
  const errors = sum("errors");
  const errorRate = requests ? (errors / requests) * 100 : 0;

  return (
    <>
      <PageHeader
        title={t("console.nav.health")}
        description={t("console.healthBody")}
        action={
          <Button variant="secondary" icon={RefreshCw} onClick={() => void load()}>
            {t("console.refresh")}
          </Button>
        }
      />
      <FormError message={error} />
      {!h ? (
        <Skeleton className="h-64 w-full" />
      ) : (
        <div className="flex flex-col gap-6">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <StatCard
              icon={Activity}
              label={t("console.requestsHour")}
              value={format.number(requests)}
              status="ok"
            />
            <StatCard
              icon={OctagonAlert}
              label={t("console.errorsHour")}
              value={format.number(errors)}
              status={errorRate > 1 ? "danger" : errors ? "warn" : "ok"}
              hint={t("console.errorRate", { rate: errorRate.toFixed(2) })}
            />
            <StatCard
              icon={MapPin}
              label={t("console.pingsHour")}
              value={format.number(sum("locationPings"))}
              hint={t("console.pingBacklog", {
                waiting: h.pingStream.length ?? "—",
                dead: h.pingStream.dead ?? "—",
              })}
              status={h.pingStream.dead ? "warn" : "ok"}
            />
            <StatCard
              icon={MessageSquare}
              label={t("console.failedMessages")}
              value={format.number(h.messages.failedLast24h)}
              status={h.messages.failedLast24h ? "warn" : "ok"}
            />
          </div>

          <Card>
            <CardHeader>
              <CardTitle>{t("console.lastHour")}</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <Bars label={t("console.requests")} values={h.minutes.map((m) => m.requests)} />
              <Bars label={t("console.errors")} values={h.minutes.map((m) => m.errors)} danger />
              <Bars label={t("console.pings")} values={h.minutes.map((m) => m.locationPings)} />
            </CardContent>
          </Card>

          <div className="grid gap-6 lg:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle>{t("console.queues")}</CardTitle>
              </CardHeader>
              <CardContent>
                {!h.queues ? (
                  <p className="text-sm text-muted-foreground">{t("console.queuesUnknown")}</p>
                ) : (
                  <table className="w-full text-sm">
                    <thead className="border-b text-left">
                      <tr>
                        <th className="py-2 font-semibold">{t("console.queue")}</th>
                        <th className="py-2 text-right font-semibold">{t("console.waiting")}</th>
                        <th className="py-2 text-right font-semibold">{t("console.running")}</th>
                        <th className="py-2 text-right font-semibold">{t("console.failed")}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y">
                      {Object.entries(h.queues).map(([name, c]) => (
                        <tr key={name}>
                          <td className="py-2">{name}</td>
                          <td className="py-2 text-right tabular-nums">{c.waiting ?? 0}</td>
                          <td className="py-2 text-right tabular-nums">{c.active ?? 0}</td>
                          <td className="py-2 text-right tabular-nums">{c.failed ?? 0}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle>{t("console.messageSpend")}</CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-3 text-sm">
                <p>
                  {h.messages.thisMonthByChannel.length === 0
                    ? t("console.noMessages")
                    : h.messages.thisMonthByChannel.map((c) => `${c.channel}: ${c.n}`).join(" · ")}
                </p>
                <ul className="divide-y">
                  {h.messages.topCompanies.map((c) => (
                    <li key={c.id} className="flex justify-between py-2">
                      <span>{c.name}</span>
                      <span className="tabular-nums">
                        {c.used} / {c.quota}
                      </span>
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          </div>
          <p className="text-sm text-muted-foreground">
            {t("console.updated", {
              time: format.dateTime(new Date(h.at), { timeStyle: "medium" }),
            })}
          </p>
        </div>
      )}
    </>
  );
}
