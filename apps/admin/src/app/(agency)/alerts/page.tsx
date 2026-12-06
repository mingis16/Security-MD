"use client";

import {
  ALERT_KINDS,
  type AlertDetail,
  type AlertKind,
  type AlertListItem,
  EMERGENCY_KINDS,
  REPLACEABLE_KINDS,
  type ReplacementCandidate,
  type UiStatus,
} from "@guardops/shared";
import {
  Check,
  ChevronDown,
  ChevronUp,
  Hand,
  PartyPopper,
  Siren,
  UserRoundPlus,
  X,
} from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useFormatter, useTranslations } from "next-intl";
import { Suspense, useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { FormError } from "@/components/ui/form-error";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusChip } from "@/components/ui/status-chip";
import { api, errorText } from "@/lib/api";
import { useLiveSocket } from "@/lib/live";
import { useSession } from "@/lib/session";
import { cn } from "@/lib/utils";

const VIEWS = ["active", "resolved"] as const;
type View = (typeof VIEWS)[number];

const changed = () => window.dispatchEvent(new Event("guardops:alerts-changed"));

function tone(a: AlertListItem): UiStatus {
  if (a.status === "resolved") return "idle";
  if (a.status === "acknowledged") return "warn";
  return a.priority === "high" ? "danger" : "warn";
}

/**
 * Operations → Alerts (spec §14): every alert, newest first — SOS and missed safety checks on top
 * while open. "I'm on it" stops the ladder (an SOS tells the guard help is coming); "Resolve" closes
 * it with a note; late or absent guards get "Send a replacement". Updates arrive live.
 */
function AlertsPageInner() {
  const t = useTranslations("alerts");
  const tc = useTranslations("common");
  const format = useFormatter();
  const params = useSearchParams();
  const { session, can } = useSession();
  const tz = session?.company.timezone ?? "UTC";
  const [view, setView] = useState<View>("active");
  const [kind, setKind] = useState<AlertKind | "">(
    (ALERT_KINDS as readonly string[]).includes(params.get("kind") ?? "")
      ? (params.get("kind") as AlertKind)
      : "",
  );
  const [site, setSite] = useState("");
  const [sites, setSites] = useState<{ id: string; name: string }[]>([]);
  const [items, setItems] = useState<AlertListItem[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useState(false);

  const fail = useCallback(
    (err: unknown) => setError(errorText(err, tc("error"), tc("offline"))),
    [tc],
  );

  useEffect(() => {
    api<{ id: string; name: string }[]>("/v1/sites")
      .then(setSites)
      .catch(() => undefined);
  }, []);

  const load = useCallback(() => {
    const q = new URLSearchParams({ status: view, limit: "100" });
    if (kind) q.set("kind", kind);
    if (site) q.set("siteId", site);
    api<AlertListItem[]>(`/v1/alerts?${q}`)
      .then((list) => {
        setItems(list);
        setError(null);
      })
      .catch(fail);
  }, [view, kind, site, fail]);

  useEffect(() => {
    setItems(null);
    load();
  }, [load]);

  // Live: something changed → re-read (cheap; at most a few times a minute).
  useLiveSocket({
    onGuards: () => undefined,
    onAlerts: (e) => {
      load();
      changed();
      if (e.emergency) {
        setFlash(true);
        setTimeout(() => setFlash(false), 4000);
      }
    },
    onResync: load,
  });

  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      load();
      changed();
    } catch (err) {
      fail(err);
    }
  };

  const sorted = [...(items ?? [])].sort((a, b) => {
    const ea = EMERGENCY_KINDS.has(a.kind) && a.status === "open" ? 0 : 1;
    const eb = EMERGENCY_KINDS.has(b.kind) && b.status === "open" ? 0 : 1;
    return ea - eb || Date.parse(b.createdAt) - Date.parse(a.createdAt);
  });

  return (
    <>
      <PageHeader title={t("title")} description={t("description")} />
      {flash ? (
        <div
          role="alert"
          className="mb-4 flex items-center gap-3 rounded-lg bg-status-danger p-4 font-semibold text-status-danger-on"
        >
          <Siren aria-hidden className="size-6" /> {t("emergencyNow")}
        </div>
      ) : null}

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div role="tablist" className="flex gap-2">
          {VIEWS.map((v) => (
            <button
              key={v}
              role="tab"
              type="button"
              aria-selected={view === v}
              onClick={() => setView(v)}
              className={cn(
                "h-11 rounded-md border px-4 font-medium",
                view === v ? "border-primary bg-primary text-primary-foreground" : "bg-card",
              )}
            >
              {t(`view.${v}`)}
            </button>
          ))}
        </div>
        <select
          aria-label={t("allKinds")}
          className="h-11 min-w-44 rounded-md border border-input bg-card px-3"
          value={kind}
          onChange={(e) => setKind(e.target.value as AlertKind | "")}
        >
          <option value="">{t("allKinds")}</option>
          {ALERT_KINDS.map((k) => (
            <option key={k} value={k}>
              {t(`kind.${k}`)}
            </option>
          ))}
        </select>
        <select
          aria-label={t("allSites")}
          className="h-11 min-w-44 rounded-md border border-input bg-card px-3"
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
      </div>

      <FormError message={error} />

      {!items ? (
        <Skeleton className="h-64 w-full" />
      ) : !sorted.length ? (
        <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed bg-card px-6 py-12 text-center">
          <PartyPopper aria-hidden className="size-10 text-status-ok-fg" />
          <p className="text-lg font-semibold">
            {view === "active" ? t("noneActive") : t("noneResolved")}
          </p>
        </div>
      ) : (
        <ul className="flex flex-col gap-2">
          {sorted.map((a) => (
            <li key={a.id}>
              <Card
                data-testid="alert-item"
                className={cn(
                  "flex flex-col gap-3 p-3",
                  EMERGENCY_KINDS.has(a.kind) && a.status === "open" && "border-status-danger",
                )}
              >
                <div className="flex flex-wrap items-center gap-3">
                  <StatusChip size="sm" status={tone(a)} label={t(`kind.${a.kind}`)} />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="font-semibold">
                      {a.guardName ?? "—"} · {a.siteName ?? "—"}
                    </span>
                    <span className="text-sm text-muted-foreground">
                      {format.dateTime(new Date(a.createdAt), {
                        dateStyle: "medium",
                        timeStyle: "short",
                        timeZone: tz,
                      })}{" "}
                      · {t(`status.${a.status}`)}
                      {a.status === "acknowledged" && a.acknowledgedByName
                        ? ` (${a.acknowledgedByName})`
                        : ""}
                      {a.stepsTotal > 0 && a.status !== "resolved"
                        ? ` · ${t("steps", { done: a.stepsDone, total: a.stepsTotal })}`
                        : ""}
                    </span>
                  </span>
                  {can("alerts.manage") && a.status === "open" ? (
                    <Button
                      variant={EMERGENCY_KINDS.has(a.kind) ? "danger" : "secondary"}
                      icon={Hand}
                      onClick={() =>
                        void act(() => api(`/v1/alerts/${a.id}/acknowledge`, { method: "POST" }))
                      }
                    >
                      {t("acknowledge")}
                    </Button>
                  ) : null}
                  <Button
                    variant="ghost"
                    icon={open === a.id ? ChevronUp : ChevronDown}
                    aria-expanded={open === a.id}
                    onClick={() => setOpen(open === a.id ? null : a.id)}
                  >
                    {t("details")}
                  </Button>
                </div>
                {open === a.id ? (
                  <AlertPanel
                    alert={a}
                    tz={tz}
                    canManage={can("alerts.manage")}
                    canReplace={can("alerts.manage") && can("schedule.write")}
                    act={act}
                  />
                ) : null}
              </Card>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function AlertPanel({
  alert,
  tz,
  canManage,
  canReplace,
  act,
}: {
  alert: AlertListItem;
  tz: string;
  canManage: boolean;
  canReplace: boolean;
  act: (fn: () => Promise<unknown>) => Promise<void>;
}) {
  const t = useTranslations("alerts");
  const tc = useTranslations("common");
  const format = useFormatter();
  const [d, setD] = useState<AlertDetail | null>(null);
  const [note, setNote] = useState("");
  const [cands, setCands] = useState<ReplacementCandidate[] | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    api<AlertDetail>(`/v1/alerts/${alert.id}`)
      .then(setD)
      .catch((e: unknown) => setErr(errorText(e, tc("error"), tc("offline"))));
  }, [alert.id, alert.status, tc]);

  const time = (iso: string) =>
    format.dateTime(new Date(iso), { timeStyle: "short", dateStyle: "short", timeZone: tz });
  const replaceable = REPLACEABLE_KINDS.has(alert.kind) && alert.status !== "resolved";

  // Timeline types and delivery states are open strings from the server: show the word if we know it.
  const loose = (k: string) => (t.has(k as never) ? t(k as never) : (k.split(".").pop() ?? k));
  return (
    <div className="flex flex-col gap-4 border-t pt-3">
      <FormError message={err} />
      {!d ? (
        <Skeleton className="h-24 w-full" />
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          <section>
            <h3 className="mb-2 text-sm font-semibold">{t("timeline")}</h3>
            <ol className="flex flex-col gap-1 text-sm">
              {d.timeline.map((e, i) => (
                <li key={i} className="flex gap-2">
                  <span className="w-28 shrink-0 tabular-nums text-muted-foreground">
                    {time(e.at)}
                  </span>
                  <span>
                    {loose(`event.${e.type}`)}
                    {e.told !== undefined ? ` · ${t("told", { count: e.told })}` : ""}
                    {e.byName ? ` · ${e.byName}` : ""}
                    {e.note && e.type !== "replaced" ? ` — “${e.note}”` : ""}
                  </span>
                </li>
              ))}
            </ol>
          </section>
          <section>
            <h3 className="mb-2 text-sm font-semibold">{t("messages")}</h3>
            {!d.notifications.length ? (
              <p className="text-sm text-muted-foreground">{t("noMessages")}</p>
            ) : (
              <ul className="flex flex-col gap-1 text-sm">
                {d.notifications.map((n) => (
                  <li key={n.id} className="flex flex-wrap gap-2">
                    <span className="w-28 shrink-0 tabular-nums text-muted-foreground">
                      {time(n.createdAt)}
                    </span>
                    <span className="font-medium">{n.userName ?? "—"}</span>
                    <span>{t(`channel.${n.channel}`)}</span>
                    <StatusChip
                      size="sm"
                      status={
                        n.status === "failed"
                          ? "danger"
                          : n.status === "skipped"
                            ? "idle"
                            : n.status === "queued"
                              ? "warn"
                              : "ok"
                      }
                      label={loose(`delivery.${n.status}`)}
                    />
                    {n.error ? <span className="text-muted-foreground">{n.error}</span> : null}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}

      {canManage && alert.status !== "resolved" ? (
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex min-w-64 flex-1 flex-col gap-1 text-sm font-medium">
            {t("note")}
            <input
              className="h-11 rounded-md border border-input bg-card px-3"
              value={note}
              maxLength={500}
              onChange={(e) => setNote(e.target.value)}
              placeholder={t("notePlaceholder")}
            />
          </label>
          <Button
            variant="success"
            icon={Check}
            onClick={() =>
              void act(() =>
                api(`/v1/alerts/${alert.id}/resolve`, {
                  method: "POST",
                  body: note.trim() ? { note: note.trim() } : {},
                }),
              )
            }
          >
            {t("resolve")}
          </Button>
          {replaceable && canReplace ? (
            <Button
              variant="secondary"
              icon={UserRoundPlus}
              onClick={() =>
                api<ReplacementCandidate[]>(`/v1/alerts/${alert.id}/replacements`)
                  .then(setCands)
                  .catch((e: unknown) => setErr(errorText(e, tc("error"), tc("offline"))))
              }
            >
              {t("replace")}
            </Button>
          ) : null}
        </div>
      ) : null}

      {cands ? (
        <section aria-label={t("replace")} className="rounded-lg border bg-muted/40 p-3">
          <div className="mb-2 flex items-center justify-between">
            <h3 className="font-semibold">{t("replaceTitle")}</h3>
            <Button variant="ghost" icon={X} onClick={() => setCands(null)}>
              {tc("close")}
            </Button>
          </div>
          {!cands.length ? (
            <p className="text-sm">{t("noCandidates")}</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {cands.map((c) => (
                <li
                  key={c.guardId}
                  className="flex flex-wrap items-center gap-3 rounded-md bg-card p-2"
                >
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="font-semibold">
                      {c.name}
                      {c.badge ? ` · ${c.badge}` : ""}
                    </span>
                    <span className="text-sm text-muted-foreground">
                      {c.distanceM === null
                        ? t("distanceUnknown")
                        : t("distance", { km: (c.distanceM / 1000).toFixed(1) })}{" "}
                      · {t("hours", { hours: c.hoursThisWeek })}
                      {c.warnings.includes("SECOND_SHIFT_NEEDS_APPROVAL")
                        ? ` · ${t("secondShift")}`
                        : ""}
                    </span>
                  </span>
                  <Button
                    icon={UserRoundPlus}
                    onClick={() =>
                      void act(async () => {
                        await api(`/v1/alerts/${alert.id}/replace`, {
                          method: "POST",
                          body: { guardId: c.guardId },
                        });
                        setCands(null);
                      })
                    }
                  >
                    {t("send")}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}
    </div>
  );
}

export default function AlertsPage() {
  return (
    <Suspense fallback={<Skeleton className="h-64 w-full" />}>
      <AlertsPageInner />
    </Suspense>
  );
}
