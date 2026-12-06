"use client";

import { localDateOf, type TodayPage as TodayData, type UiStatus } from "@guardops/shared";
import { BatteryLow, ChevronLeft, ChevronRight, Search } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { FormError } from "@/components/ui/form-error";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusChip } from "@/components/ui/status-chip";
import { api, errorText } from "@/lib/api";
import { useSession } from "@/lib/session";
import { cn } from "@/lib/utils";

const STATUSES: UiStatus[] = ["danger", "warn", "ok", "idle"];
const REFRESH_MS = 30_000;

/**
 * Today (spec §12.2): every shift of the day with its status in words — problems first. Filters by
 * day, site, status and name; refreshes every 30 s while open.
 */
export default function TodayPage() {
  const t = useTranslations("today");
  const tc = useTranslations("common");
  const format = useFormatter();
  const { session } = useSession();
  const tz = session?.company.timezone ?? "UTC";
  const [day, setDay] = useState(() => localDateOf(new Date(), tz));
  const [site, setSite] = useState("");
  const [status, setStatus] = useState<UiStatus | "">("");
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [sites, setSites] = useState<{ id: string; name: string }[]>([]);
  const [data, setData] = useState<TodayData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<{ id: string; name: string }[]>("/v1/sites")
      .then(setSites)
      .catch(() => undefined);
  }, []);

  // Typing waits a moment before searching.
  useEffect(() => {
    const id = setTimeout(() => setQuery(q.trim()), 300);
    return () => clearTimeout(id);
  }, [q]);

  useEffect(() => setPage(1), [day, site, status, query]);

  useEffect(() => {
    let alive = true;
    const p = new URLSearchParams({ day, page: String(page) });
    if (site) p.set("siteId", site);
    if (status) p.set("status", status);
    if (query) p.set("q", query);
    const read = () =>
      api<TodayData>(`/v1/today?${p}`)
        .then((d) => {
          if (!alive) return;
          setData(d);
          setError(null);
        })
        .catch((err) => alive && setError(errorText(err, tc("error"), tc("offline"))));
    void read();
    const id = setInterval(() => void read(), REFRESH_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [day, site, status, query, page, tc]);

  const time = (iso: string | null) =>
    iso
      ? format.dateTime(new Date(iso), { hour: "2-digit", minute: "2-digit", timeZone: tz })
      : "—";
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;

  return (
    <>
      <PageHeader title={t("title")} description={t("body")} />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <input
          type="date"
          aria-label={t("day")}
          className="h-11 rounded-md border border-input bg-card px-3"
          value={day}
          onChange={(e) => e.target.value && setDay(e.target.value)}
        />
        <select
          aria-label={t("allSites")}
          className="h-11 min-w-48 rounded-md border border-input bg-card px-3"
          value={site}
          onChange={(e) => setSite(e.target.value)}
        >
          <option value="">{t("allSites")}</option>
          {sites.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        <label className="relative">
          <Search
            aria-hidden
            className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <input
            type="search"
            aria-label={t("search")}
            placeholder={t("search")}
            className="h-11 w-56 rounded-md border border-input bg-card pl-9 pr-3"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </label>
      </div>
      <div className="mb-4 flex flex-wrap gap-1" role="group" aria-label={t("allStatuses")}>
        {STATUSES.map((s) => (
          <button
            key={s}
            type="button"
            aria-pressed={status === s}
            onClick={() => setStatus(status === s ? "" : s)}
            className={cn("rounded-full", status === s && "ring-2 ring-primary")}
          >
            <StatusChip status={s} label={`${t(`status.${s}`)} · ${data?.counts[s] ?? 0}`} />
          </button>
        ))}
      </div>
      <div className="mb-4">
        <FormError message={error} />
      </div>

      {!data ? (
        <Skeleton className="h-64 w-full" />
      ) : !data.items.length ? (
        <p className="rounded-lg border border-dashed bg-card p-8 text-center text-muted-foreground">
          {status || site || query ? t("noMatch") : t("nobody")}
        </p>
      ) : (
        <Card className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b bg-muted/50 text-muted-foreground">
              <tr>
                <th className="p-3 font-semibold">{t("col.status")}</th>
                <th className="p-3 font-semibold">{t("col.guard")}</th>
                <th className="p-3 font-semibold">{t("col.site")}</th>
                <th className="p-3 font-semibold">{t("col.shift")}</th>
                <th className="p-3 font-semibold">{t("col.clock")}</th>
                <th className="p-3 font-semibold">{t("col.seen")}</th>
                <th className="p-3 font-semibold">{t("col.patrols")}</th>
              </tr>
            </thead>
            <tbody>
              {data.items.map((r) => (
                <tr key={r.assignmentId} data-testid="today-row" className="border-b last:border-0">
                  <td className="p-3">
                    <StatusChip
                      size="sm"
                      status={r.status}
                      label={
                        r.assignmentStatus === "on_leave" ? t("onLeave") : t(`pin.${r.reason}`)
                      }
                    />
                  </td>
                  <td className="p-3 font-semibold">{r.guardName}</td>
                  <td className="p-3">
                    {r.siteName}
                    {r.postName ? (
                      <span className="text-muted-foreground"> · {r.postName}</span>
                    ) : null}
                  </td>
                  <td className="p-3 tabular-nums">
                    {time(r.startAt)}–{time(r.endAt)}
                  </td>
                  <td className="p-3 tabular-nums">
                    {time(r.clockedInAt)} / {time(r.clockedOutAt)}
                    {r.lateMinutes ? (
                      <span className="ml-2 text-status-warn-fg">
                        {t("lateBy", { min: r.lateMinutes })}
                      </span>
                    ) : null}
                  </td>
                  <td className="p-3 tabular-nums">
                    {time(r.lastSeenAt)}
                    {r.battery !== null && r.battery <= 15 ? (
                      <BatteryLow
                        aria-label={`${r.battery}%`}
                        className="ml-2 inline size-4 text-status-warn-fg"
                      />
                    ) : null}
                  </td>
                  <td className="p-3 tabular-nums">
                    {r.patrol ? `${r.patrol.done}/${r.patrol.expected}` : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
      {data && data.total > data.pageSize ? (
        <div className="mt-4 flex items-center gap-3">
          <Button
            variant="secondary"
            icon={ChevronLeft}
            disabled={page <= 1}
            onClick={() => setPage(page - 1)}
          >
            {t("prev")}
          </Button>
          <span className="text-sm text-muted-foreground">
            {t("page", { page, pages })} · {t("total", { count: data.total })}
          </span>
          <Button
            variant="secondary"
            icon={ChevronRight}
            disabled={page >= pages}
            onClick={() => setPage(page + 1)}
          >
            {t("next")}
          </Button>
        </div>
      ) : null}
    </>
  );
}
