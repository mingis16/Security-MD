"use client";

import type {
  LiveAlertEvent,
  LiveDelta,
  LiveGuard,
  LiveRoute,
  LiveSnapshot,
  UiStatus,
} from "@guardops/shared";
import { BatteryLow, Search, Wifi, WifiOff, X } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LiveMapView } from "@/components/live/live-map-view";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { FormError } from "@/components/ui/form-error";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusChip } from "@/components/ui/status-chip";
import { api, errorText } from "@/lib/api";
import { applyDeltas, type PinnedGuard, pinGuard, sortGuards, useLiveSocket } from "@/lib/live";
import { useSession } from "@/lib/session";
import { cn } from "@/lib/utils";

const STATUSES: UiStatus[] = ["danger", "warn", "ok", "idle"];
/** Pins also change with time alone (late, SOS fading): re-colour every 30 s. */
const TICK_MS = 30_000;

/**
 * Live Map (spec §12.2, §15): every guard on duty or about to start, coloured by status, clustered
 * when zoomed out. The list beside it says the same in words (and is what screen readers use). Click
 * a guard for their route and the shift's events. Updates arrive over the WebSocket.
 */
export default function LiveMapPage() {
  const t = useTranslations("live");
  const tc = useTranslations("common");
  const format = useFormatter();
  const { session } = useSession();
  const tz = session?.company.timezone ?? "UTC";
  const [snap, setSnap] = useState<LiveSnapshot | null>(null);
  const [guards, setGuards] = useState<Map<string, LiveGuard>>(new Map());
  const [now, setNow] = useState(() => new Date());
  const [error, setError] = useState<string | null>(null);
  const [site, setSite] = useState("");
  const [status, setStatus] = useState<UiStatus | "">("");
  const [q, setQ] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [route, setRoute] = useState<LiveRoute | null>(null);
  const [alerts, setAlerts] = useState<LiveAlertEvent[]>([]);
  const resync = useRef<NodeJS.Timeout | null>(null);
  const guardsRef = useRef(guards);
  guardsRef.current = guards;

  const load = useCallback(() => {
    api<LiveSnapshot>("/v1/live/snapshot")
      .then((s) => {
        setSnap(s);
        setGuards(new Map(s.guards.map((g) => [g.guardId, g])));
        setNow(new Date());
        setError(null);
      })
      .catch((err) => setError(errorText(err, tc("error"), tc("offline"))));
  }, [tc]);

  /** A new clock-in (or changes missed while away): read the whole picture again, at most every 2 s. */
  const scheduleResync = useCallback(() => {
    if (resync.current) return;
    resync.current = setTimeout(() => {
      resync.current = null;
      load();
    }, 2000);
  }, [load]);

  useEffect(() => {
    load();
    const tick = setInterval(() => setNow(new Date()), TICK_MS);
    return () => {
      clearInterval(tick);
      if (resync.current) clearTimeout(resync.current);
    };
  }, [load]);

  const connection = useLiveSocket({
    onGuards: (deltas: LiveDelta[]) => {
      const r = applyDeltas(guardsRef.current, deltas);
      setGuards(r.guards);
      setNow(new Date());
      if (r.unknown) scheduleResync();
    },
    onAlert: (a) =>
      setAlerts((list) => [a, ...list.filter((x) => x.alertId !== a.alertId)].slice(0, 5)),
    onResync: load,
  });

  const pinned = useMemo(
    () => sortGuards([...guards.values()].map((g) => pinGuard(g, now))),
    [guards, now],
  );
  const counts = useMemo(() => {
    const c: Record<UiStatus, number> = { danger: 0, warn: 0, ok: 0, idle: 0 };
    for (const g of pinned) c[g.status]++;
    return c;
  }, [pinned]);
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return pinned.filter(
      (g) =>
        (!site || g.siteId === site) &&
        (!status || g.status === status) &&
        (!needle || g.guardName.toLowerCase().includes(needle)),
    );
  }, [pinned, site, status, q]);
  const selected = pinned.find((g) => g.guardId === selectedId) ?? null;

  useEffect(() => {
    setRoute(null);
    if (!selected) return;
    api<LiveRoute>(`/v1/live/route/${selected.assignmentId}`)
      .then(setRoute)
      .catch(() => setRoute(null));
    // A new route only when another shift is chosen.
  }, [selected?.assignmentId]);

  const nameOf = (guardId: string) => guards.get(guardId)?.guardName ?? t("someone");
  const siteName = (id: string) => snap?.sites.find((s) => s.id === id)?.name ?? "";
  const time = (iso: string) =>
    format.dateTime(new Date(iso), { hour: "2-digit", minute: "2-digit", timeZone: tz });
  const urgent = alerts.find((a) => !a.resolved && a.priority === "high");

  return (
    <>
      <PageHeader
        title={t("title")}
        description={t("body")}
        action={
          <StatusChip
            status={connection === "live" ? "ok" : connection === "signedOut" ? "danger" : "warn"}
            icon={connection === "live" ? Wifi : WifiOff}
            label={t(`connection.${connection}`)}
          />
        }
      />
      <div aria-live="polite" className="mb-3 flex flex-col gap-2">
        {urgent ? (
          <div
            role="alert"
            data-testid="live-alert"
            className="flex items-center gap-3 rounded-md border border-status-danger-border bg-status-danger-bg px-4 py-3 font-semibold text-status-danger-fg"
          >
            {t(`alert.${urgent.kind}`, {
              name: nameOf(urgent.guardId),
              site: siteName(urgent.siteId),
            })}
            <span className="font-normal">{time(urgent.at)}</span>
            <Button
              size="sm"
              variant="ghost"
              icon={X}
              className="ml-auto"
              aria-label={tc("close")}
              onClick={() => setAlerts((l) => l.filter((x) => x.alertId !== urgent.alertId))}
            />
          </div>
        ) : null}
        <FormError message={error} />
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <select
          aria-label={t("allSites")}
          className="h-11 min-w-48 rounded-md border border-input bg-card px-3"
          value={site}
          onChange={(e) => setSite(e.target.value)}
        >
          <option value="">{t("allSites")}</option>
          {(snap?.sites ?? []).map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        <div className="flex flex-wrap gap-1" role="group" aria-label={t("legend")}>
          {STATUSES.map((s) => (
            <button
              key={s}
              type="button"
              aria-pressed={status === s}
              onClick={() => setStatus(status === s ? "" : s)}
              className={cn("rounded-full", status === s && "ring-2 ring-primary")}
            >
              <StatusChip status={s} label={`${t(`legendItem.${s}`)} · ${counts[s]}`} />
            </button>
          ))}
        </div>
        <label className="relative ml-auto">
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

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_380px]">
        <div>
          <LiveMapView
            guards={shown}
            sites={snap?.sites ?? []}
            selectedId={selectedId}
            route={route}
            onSelect={setSelectedId}
            label={t("mapLabel")}
            failedText={t("mapFailed")}
          />
          {selected ? (
            <Card className="mt-4 p-4" data-testid="live-detail">
              <div className="mb-3 flex flex-wrap items-center gap-2">
                <StatusChip status={selected.status} label={t(`pin.${selected.reason}`)} />
                <span className="text-lg font-semibold">{selected.guardName}</span>
                <span className="text-muted-foreground">
                  {selected.siteName} · {time(selected.startAt)}–{time(selected.endAt)}
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  icon={X}
                  className="ml-auto"
                  aria-label={tc("close")}
                  onClick={() => setSelectedId(null)}
                />
              </div>
              {!route ? (
                <Skeleton className="h-24 w-full" />
              ) : !route.events.length ? (
                <p className="text-muted-foreground">{t("noEvents")}</p>
              ) : (
                <ol className="flex flex-col gap-1" aria-label={t("timeline")}>
                  {route.events.map((e, i) => (
                    <li key={`${e.type}-${e.at}-${i}`} className="flex gap-3">
                      <span className="w-14 tabular-nums text-muted-foreground">{time(e.at)}</span>
                      <span>
                        {t.has(`event.${e.type}` as "event.PATROL")
                          ? t(`event.${e.type}` as "event.PATROL")
                          : e.type}
                      </span>
                    </li>
                  ))}
                </ol>
              )}
              {route ? (
                <p className="mt-2 text-sm text-muted-foreground">
                  {t("routePoints", { count: route.points.length })}
                </p>
              ) : null}
            </Card>
          ) : null}
        </div>

        <section aria-label={t("listLabel")}>
          {!snap ? (
            <Skeleton className="h-96 w-full" />
          ) : !shown.length ? (
            <p className="rounded-lg border border-dashed bg-card p-6 text-center text-muted-foreground">
              {pinned.length ? t("noMatch") : t("nobody")}
            </p>
          ) : (
            <ul className="flex max-h-[70vh] flex-col gap-2 overflow-y-auto pr-1">
              {shown.map((g) => (
                <li key={g.guardId}>
                  <GuardRow
                    g={g}
                    now={now}
                    selected={g.guardId === selectedId}
                    onClick={() => setSelectedId(g.guardId)}
                  />
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </>
  );
}

function GuardRow({
  g,
  now,
  selected,
  onClick,
}: {
  g: PinnedGuard;
  now: Date;
  selected: boolean;
  onClick: () => void;
}) {
  const t = useTranslations("live");
  const format = useFormatter();
  return (
    <button
      type="button"
      data-testid="live-guard"
      data-status={g.status}
      onClick={onClick}
      className={cn(
        "flex w-full flex-col gap-1 rounded-lg border bg-card p-3 text-left hover:bg-muted",
        selected && "border-primary ring-2 ring-primary/30",
      )}
    >
      <span className="flex flex-wrap items-center gap-2">
        <StatusChip size="sm" status={g.status} label={t(`pin.${g.reason}`)} />
        <span className="font-semibold">{g.guardName}</span>
      </span>
      <span className="flex flex-wrap items-center gap-x-3 text-sm text-muted-foreground">
        <span>{g.siteName}</span>
        {g.position ? (
          <span>{t("seen", { when: format.relativeTime(new Date(g.position.at), now) })}</span>
        ) : g.clockedInAt ? (
          <span>{t("noPosition")}</span>
        ) : null}
        {g.position?.battery !== null &&
        g.position?.battery !== undefined &&
        g.position.battery <= 15 ? (
          <span className="inline-flex items-center gap-1 text-status-warn-fg">
            <BatteryLow aria-hidden className="size-4" />
            {t("battery", { pct: g.position.battery })}
          </span>
        ) : null}
      </span>
    </button>
  );
}
