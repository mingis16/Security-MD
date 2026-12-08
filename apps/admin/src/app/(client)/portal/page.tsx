"use client";

import { Building2, FileDown, UserRound } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { ReportEmailSwitch } from "@/components/portal/report-email-switch";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { FormError } from "@/components/ui/form-error";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusChip } from "@/components/ui/status-chip";
import { api, downloadFile, errorText } from "@/lib/api";
import { useSession } from "@/lib/session";

interface Overview {
  company: string;
  client: string | null;
  timezone: string;
  show: { guardNames: boolean; photos: boolean };
  sites: { id: string; name: string; address: string | null }[];
  onDuty: {
    siteId: string;
    guard: string | null;
    clockedInAt: string;
    until: string;
    patrols: { done: number; expected: number } | null;
    photoUrl: string | null;
  }[];
  today: { booked: number; absent: number; late: number; onDuty: number };
}
interface HistoryRow {
  date: string;
  siteId: string;
  site: string;
  booked: number;
  attended: number;
  absent: number;
  late: number;
  patrolPercent: number | null;
}
interface Issue {
  id: string;
  kind: string;
  site: string;
  at: string;
  status: string;
  guard: string | null;
  note: string | null;
}
type Loose = (key: string, values?: Record<string, string | number>) => string;

const dateIn = (d: Date, timeZone: string) =>
  new Intl.DateTimeFormat("en-CA", { timeZone }).format(d);

/** Client portal (spec §12.3, D-093): read-only, only this client's sites. */
export default function ClientPortalPage() {
  const t = useTranslations("portal") as unknown as Loose;
  const tc = useTranslations("common");
  const locale = useLocale();
  const { session } = useSession();
  const [ov, setOv] = useState<Overview | null>(null);
  const [history, setHistory] = useState<HistoryRow[] | null>(null);
  const [issues, setIssues] = useState<Issue[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const isClient = session?.user.role === "CLIENT_VIEWER";
  const tz = session?.company.timezone ?? "UTC";
  const today = dateIn(new Date(), tz);
  const yesterday = dateIn(new Date(Date.now() - 86_400_000), tz);
  const from = dateIn(new Date(Date.now() - 13 * 86_400_000), tz);

  useEffect(() => {
    if (!isClient) return;
    const fail = (e: unknown) => setError(errorText(e, tc("error"), tc("offline")));
    const load = () => {
      api<Overview>("/v1/portal/overview").then(setOv).catch(fail);
    };
    load();
    api<{ rows: HistoryRow[] }>(`/v1/portal/history?from=${from}&to=${today}`)
      .then((r) => setHistory(r.rows))
      .catch(fail);
    api<{ rows: Issue[] }>(`/v1/portal/issues?from=${from}&to=${today}`)
      .then((r) => setIssues(r.rows))
      .catch(fail);
    const id = setInterval(load, 60_000);
    return () => clearInterval(id);
  }, [isClient, from, today, tc]);

  if (session && !isClient) {
    return (
      <Card className="p-6">
        <p>{t("notClient")}</p>
      </Card>
    );
  }

  const time = (iso: string) =>
    new Intl.DateTimeFormat(locale, { timeZone: tz, hour: "2-digit", minute: "2-digit" }).format(
      new Date(iso),
    );
  const when = (iso: string) =>
    new Intl.DateTimeFormat(locale, {
      timeZone: tz,
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(iso));

  return (
    <>
      <PageHeader
        title={ov?.client ?? t("title")}
        description={ov?.company}
        action={
          <Button
            variant="secondary"
            icon={FileDown}
            onClick={() =>
              void downloadFile(
                `/v1/portal/report.pdf?date=${yesterday}`,
                `report-${yesterday}.pdf`,
              ).catch((e) => setError(errorText(e, tc("error"), tc("offline"))))
            }
          >
            {t("report")}
          </Button>
        }
      />
      <FormError message={error} />
      {ov === null && !error ? <Skeleton className="h-40" /> : null}
      {ov ? (
        <>
          <div className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-4">
            {(
              [
                ["onDuty", ov.today.onDuty],
                ["booked", ov.today.booked],
                ["late", ov.today.late],
                ["absent", ov.today.absent],
              ] as const
            ).map(([k, n]) => (
              <Card key={k} className="p-4" data-testid={`stat-${k}`}>
                <p className="text-sm text-muted-foreground">{t(k)}</p>
                <p className="text-3xl font-bold tabular-nums">{n}</p>
              </Card>
            ))}
          </div>
          <h2 className="mb-3 text-lg font-semibold">{t("onDuty")}</h2>
          <div className="mb-8 flex flex-col gap-4">
            {ov.sites.map((s) => {
              const here = ov.onDuty.filter((d) => d.siteId === s.id);
              return (
                <Card key={s.id} className="p-4" data-testid="portal-site">
                  <div className="mb-3 flex items-center gap-2">
                    <Building2 className="size-5 text-primary" aria-hidden />
                    <span className="font-semibold">{s.name}</span>
                    {s.address ? (
                      <span className="text-sm text-muted-foreground">· {s.address}</span>
                    ) : null}
                  </div>
                  {here.length === 0 ? (
                    <p className="text-sm text-muted-foreground">{t("nobody")}</p>
                  ) : (
                    <ul className="grid gap-3 sm:grid-cols-2">
                      {here.map((d, i) => (
                        <li
                          key={`${d.clockedInAt}-${i}`}
                          className="flex items-center gap-3 rounded-md border p-3"
                          data-testid="on-duty"
                        >
                          {d.photoUrl ? (
                            <img
                              src={d.photoUrl}
                              alt=""
                              className="size-14 rounded-md object-cover"
                            />
                          ) : (
                            <span className="inline-flex size-14 items-center justify-center rounded-md bg-muted">
                              <UserRound className="size-7 text-muted-foreground" aria-hidden />
                            </span>
                          )}
                          <span className="flex flex-col">
                            <span className="font-semibold">{d.guard ?? t("guardHidden")}</span>
                            <span className="text-sm text-muted-foreground">
                              {t("since", { time: time(d.clockedInAt) })} ·{" "}
                              {t("until", { time: time(d.until) })}
                            </span>
                            {d.patrols ? (
                              <span className="text-sm">{t("patrols", d.patrols)}</span>
                            ) : null}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </Card>
              );
            })}
          </div>
        </>
      ) : null}

      <h2 className="mb-3 text-lg font-semibold">{t("issues")}</h2>
      <Card className="mb-8">
        {issues === null && !error ? <Skeleton className="m-4 h-16" /> : null}
        {issues?.length === 0 ? <p className="p-4 text-muted-foreground">{t("noIssues")}</p> : null}
        <ul className="divide-y">
          {issues?.map((i) => (
            <li key={i.id} className="flex flex-wrap items-center gap-2 p-4" data-testid="issue">
              <StatusChip
                size="sm"
                status={i.status === "resolved" ? "ok" : i.kind === "sos" ? "danger" : "warn"}
                label={t(`status_${i.status}`)}
              />
              <span className="font-semibold">{t(`kind_${i.kind}`)}</span>
              <span className="text-sm text-muted-foreground">
                {i.site} · {when(i.at)}
                {i.guard ? ` · ${i.guard}` : ""}
              </span>
              {i.note ? <span className="w-full text-sm">{i.note}</span> : null}
            </li>
          ))}
        </ul>
      </Card>

      <h2 className="mb-3 text-lg font-semibold">{t("history")}</h2>
      <Card className="overflow-x-auto">
        {history === null && !error ? <Skeleton className="m-4 h-16" /> : null}
        <table className="w-full text-sm">
          <thead className="border-b text-left text-muted-foreground">
            <tr>
              <th className="p-3 font-medium">{t("date")}</th>
              <th className="p-3 font-medium">{t("site")}</th>
              <th className="p-3 text-right font-medium">{t("booked")}</th>
              <th className="p-3 text-right font-medium">{t("attended")}</th>
              <th className="p-3 text-right font-medium">{t("late")}</th>
              <th className="p-3 text-right font-medium">{t("absent")}</th>
              <th className="p-3 text-right font-medium">{t("patrolPercent")}</th>
            </tr>
          </thead>
          <tbody>
            {history?.map((h) => (
              <tr key={`${h.date}-${h.siteId}`} className="border-b last:border-0">
                <td className="p-3 tabular-nums">{h.date}</td>
                <td className="p-3">{h.site}</td>
                <td className="p-3 text-right tabular-nums">{h.booked}</td>
                <td className="p-3 text-right tabular-nums">{h.attended}</td>
                <td className="p-3 text-right tabular-nums">{h.late}</td>
                <td className="p-3 text-right tabular-nums">{h.absent}</td>
                <td className="p-3 text-right tabular-nums">
                  {h.patrolPercent === null ? "—" : `${h.patrolPercent}%`}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      <ReportEmailSwitch />
    </>
  );
}
