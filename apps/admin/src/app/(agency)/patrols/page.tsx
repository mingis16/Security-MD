"use client";

import {
  type AlertView,
  localDateOf,
  PATROL_ISSUES,
  type PatrolIssue,
  type PatrolIssueItem,
  type PatrolShiftRow,
  type PatrolSummaryRow,
} from "@guardops/shared";
import { Check, Download, PartyPopper } from "lucide-react";
import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { completionTone, ShiftDetail } from "@/components/patrols/shift-detail";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { FormError } from "@/components/ui/form-error";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusChip } from "@/components/ui/status-chip";
import { api, downloadFile, errorText } from "@/lib/api";
import { dayRange } from "@/lib/patrols";
import { useSession } from "@/lib/session";
import { cn } from "@/lib/utils";

const TABS = ["shifts", "summary", "issues", "alerts"] as const;
type Tab = (typeof TABS)[number];
const DAY = 86_400_000;

/**
 * Operations → Patrols (spec §10.6): today's shifts with "14/16 · 88%", one shift's dots and ticks,
 * completion by site / guard / day, problems reported, patrol alerts, and a spreadsheet export.
 * Supervisors see only their own sites (the API decides).
 */
export default function PatrolsPage() {
  const t = useTranslations("patrols");
  const tc = useTranslations("common");
  const ta = useTranslations("alerts");
  const format = useFormatter();
  const { session, can } = useSession();
  const tz = session?.company.timezone ?? "UTC";
  const [tab, setTab] = useState<Tab>("shifts");
  const [date, setDate] = useState(() => localDateOf(new Date(), tz));
  const [sites, setSites] = useState<{ id: string; name: string }[]>([]);
  const [site, setSite] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [shifts, setShifts] = useState<PatrolShiftRow[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [by, setBy] = useState<"site" | "guard" | "day">("site");
  const [summary, setSummary] = useState<PatrolSummaryRow[] | null>(null);
  const [issueType, setIssueType] = useState<PatrolIssue | "">("");
  const [issues, setIssues] = useState<PatrolIssueItem[] | null>(null);
  const [alerts, setAlerts] = useState<AlertView[] | null>(null);

  useEffect(() => {
    api<{ id: string; name: string }[]>("/v1/sites")
      .then(setSites)
      .catch(() => undefined);
  }, []);

  const query = useCallback(
    (days = 1) => {
      const r = dayRange(date, tz);
      const q = new URLSearchParams({
        from: days === 1 ? r.from : new Date(Date.parse(r.to) - days * DAY).toISOString(),
        to: r.to,
      });
      if (site) q.set("site", site);
      return q;
    },
    [date, tz, site],
  );
  const fail = useCallback(
    (err: unknown) => setError(errorText(err, tc("error"), tc("offline"))),
    [tc],
  );

  useEffect(() => {
    setError(null);
    if (tab === "shifts") {
      setShifts(null);
      api<PatrolShiftRow[]>(`/v1/patrols/shifts?${query()}`).then(setShifts).catch(fail);
    } else if (tab === "summary") {
      setSummary(null);
      // The last 7 days up to the chosen day.
      const q = query(7);
      q.set("by", by);
      q.set("tz", tz);
      api<PatrolSummaryRow[]>(`/v1/patrols/summary?${q}`).then(setSummary).catch(fail);
    } else if (tab === "issues") {
      setIssues(null);
      const q = query(7);
      if (issueType) q.set("type", issueType);
      api<{ items: PatrolIssueItem[] }>(`/v1/patrols/issues?${q}`)
        .then((r) => setIssues(r.items))
        .catch(fail);
    } else {
      setAlerts(null);
      // Only patrol alerts here; every kind of alert lives on the Alerts page (Phase 7).
      api<AlertView[]>("/v1/alerts?status=active")
        .then((list) =>
          setAlerts(list.filter((a) => a.kind === "patrol_missed" || a.kind === "patrol_issue")),
        )
        .catch(fail);
    }
  }, [tab, query, by, tz, issueType, fail]);

  const resolve = async (id: string) => {
    try {
      await api(`/v1/alerts/${id}/resolve`, { method: "POST" });
      setAlerts((a) => a?.filter((x) => x.id !== id) ?? null);
    } catch (err) {
      fail(err);
    }
  };

  const time = (iso: string) =>
    format.dateTime(new Date(iso), { timeStyle: "short", timeZone: tz });
  const pct = (p: number | null) => (p === null ? "—" : `${p}%`);

  return (
    <>
      <PageHeader
        title={t("title")}
        description={t("description")}
        action={
          can("reports.read") ? (
            <Button
              variant="secondary"
              icon={Download}
              onClick={() =>
                void downloadFile(
                  `/v1/patrols/export.csv?${query(7)}`,
                  `patrols-${date}.csv`,
                ).catch(fail)
              }
            >
              {t("export")}
            </Button>
          ) : undefined
        }
      />

      <div role="tablist" className="mb-4 flex flex-wrap gap-2">
        {TABS.map((k) => (
          <button
            key={k}
            role="tab"
            type="button"
            aria-selected={tab === k}
            onClick={() => setTab(k)}
            className={cn(
              "h-11 rounded-md border px-4 font-medium",
              tab === k ? "border-primary bg-primary text-primary-foreground" : "bg-card",
            )}
          >
            {t(`tab.${k}`)}
          </button>
        ))}
      </div>

      {tab !== "alerts" ? (
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <input
            type="date"
            aria-label={t("day")}
            className="h-11 rounded-md border border-input bg-card px-3"
            value={date}
            onChange={(e) => e.target.value && setDate(e.target.value)}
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
          {tab === "summary" ? (
            <select
              aria-label={t("groupBy")}
              className="h-11 rounded-md border border-input bg-card px-3"
              value={by}
              onChange={(e) => setBy(e.target.value as typeof by)}
            >
              {(["site", "guard", "day"] as const).map((b) => (
                <option key={b} value={b}>
                  {t(`by.${b}`)}
                </option>
              ))}
            </select>
          ) : null}
          {tab === "issues" ? (
            <select
              aria-label={t("allIssues")}
              className="h-11 min-w-48 rounded-md border border-input bg-card px-3"
              value={issueType}
              onChange={(e) => setIssueType(e.target.value as PatrolIssue | "")}
            >
              <option value="">{t("allIssues")}</option>
              {PATROL_ISSUES.map((i) => (
                <option key={i} value={i}>
                  {t(`issue.${i}`)}
                </option>
              ))}
            </select>
          ) : null}
          {tab !== "shifts" ? (
            <span className="text-sm text-muted-foreground">{t("last7")}</span>
          ) : null}
        </div>
      ) : null}

      <div className="mb-4">
        <FormError message={error} />
      </div>

      {tab === "shifts" ? (
        !shifts ? (
          <Skeleton className="h-64 w-full" />
        ) : !shifts.length ? (
          <Empty text={t("noShifts")} />
        ) : (
          <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
            <ul className="flex flex-col gap-2">
              {shifts.map((s) => (
                <li key={s.assignmentId}>
                  <Card
                    data-testid="patrol-shift"
                    className={cn(
                      "p-3",
                      open === s.assignmentId && "border-primary ring-2 ring-primary/30",
                    )}
                  >
                    <button
                      type="button"
                      className="flex w-full flex-col gap-1 text-left"
                      onClick={() => setOpen(s.assignmentId)}
                    >
                      <span className="flex flex-wrap items-center gap-2 font-semibold">
                        {s.guardName}
                        <StatusChip
                          size="sm"
                          status={completionTone(s.percent)}
                          label={`${t("doneOf", { done: s.completed, expected: s.expected })} · ${pct(s.percent)}`}
                        />
                        {s.issues ? (
                          <StatusChip
                            size="sm"
                            status="danger"
                            label={t("issuesCount", { count: s.issues })}
                          />
                        ) : null}
                      </span>
                      <span className="text-sm text-muted-foreground">
                        {s.siteName}
                        {s.postName ? ` · ${s.postName}` : ""} · {time(s.startAt)}–{time(s.endAt)}
                        {s.missed ? ` · ${t("missedCount", { count: s.missed })}` : ""}
                      </span>
                    </button>
                  </Card>
                </li>
              ))}
            </ul>
            <section className="lg:sticky lg:top-4 lg:self-start">
              {open ? (
                <ShiftDetail assignmentId={open} timezone={tz} />
              ) : (
                <p className="rounded-lg border border-dashed p-6 text-center text-muted-foreground">
                  {t("pick")}
                </p>
              )}
            </section>
          </div>
        )
      ) : null}

      {tab === "summary" ? (
        !summary ? (
          <Skeleton className="h-64 w-full" />
        ) : !summary.length ? (
          <Empty text={t("noShifts")} />
        ) : (
          <div className="overflow-x-auto rounded-lg border bg-card">
            <table className="w-full text-left text-sm">
              <thead className="border-b text-muted-foreground">
                <tr>
                  <th className="p-3">{t(`by.${by}`)}</th>
                  <th className="p-3 text-right">{t("col.shifts")}</th>
                  <th className="p-3 text-right">{t("col.done")}</th>
                  <th className="p-3 text-right">{t("col.late")}</th>
                  <th className="p-3 text-right">{t("col.missed")}</th>
                  <th className="p-3 text-right">{t("col.completion")}</th>
                </tr>
              </thead>
              <tbody>
                {summary.map((r) => (
                  <tr key={r.key} data-testid="summary-row" className="border-b last:border-0">
                    <td className="p-3 font-medium">{r.label}</td>
                    <td className="p-3 text-right tabular-nums">{r.shifts}</td>
                    <td className="p-3 text-right tabular-nums">
                      {r.completed}/{r.expected}
                    </td>
                    <td className="p-3 text-right tabular-nums">{r.late}</td>
                    <td className="p-3 text-right tabular-nums">{r.missed}</td>
                    <td className="p-3 text-right">
                      <StatusChip
                        size="sm"
                        status={completionTone(r.percent)}
                        label={pct(r.percent)}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      ) : null}

      {tab === "issues" ? (
        !issues ? (
          <Skeleton className="h-64 w-full" />
        ) : !issues.length ? (
          <Empty text={t("noIssues")} />
        ) : (
          <ul className="flex flex-col gap-2">
            {issues.map((i) => (
              <li key={i.id}>
                <Card data-testid="issue-item" className="flex flex-col gap-2 p-3">
                  <span className="flex flex-wrap items-center gap-2 font-semibold">
                    {i.issues.map((x) => (
                      <StatusChip key={x} size="sm" status="danger" label={t(`issue.${x}`)} />
                    ))}
                    {i.guardName}
                    <span className="font-normal text-muted-foreground">
                      {i.siteName ?? ""} ·{" "}
                      {format.dateTime(new Date(i.time), {
                        dateStyle: "medium",
                        timeStyle: "short",
                        timeZone: tz,
                      })}
                    </span>
                  </span>
                  {i.comment ? <p>“{i.comment}”</p> : null}
                  <span className="flex flex-wrap items-center gap-3">
                    {i.photoUrl ? (
                      <a href={i.photoUrl} target="_blank" rel="noreferrer">
                        <img src={i.photoUrl} alt={t("photo")} className="h-24 rounded-md border" />
                      </a>
                    ) : null}
                    {i.voiceUrl ? (
                      <audio controls preload="none" src={i.voiceUrl} aria-label={t("voice")} />
                    ) : null}
                  </span>
                </Card>
              </li>
            ))}
          </ul>
        )
      ) : null}

      {tab === "alerts" ? (
        <p className="mb-3">
          <Link href="/alerts" className="font-medium text-primary underline">
            {t("allAlerts")}
          </Link>
        </p>
      ) : null}
      {tab === "alerts" ? (
        !alerts ? (
          <Skeleton className="h-64 w-full" />
        ) : !alerts.length ? (
          <Empty text={t("noAlerts")} />
        ) : (
          <ul className="flex flex-col gap-2">
            {alerts.map((a) => (
              <li key={a.id}>
                <Card data-testid="alert-item" className="flex flex-wrap items-center gap-3 p-3">
                  <StatusChip
                    size="sm"
                    status={a.priority === "high" ? "danger" : "warn"}
                    label={ta(`kind.${a.kind}`)}
                  />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="font-semibold">
                      {a.guardName ?? "—"} · {a.siteName ?? "—"}
                    </span>
                    <span className="text-sm text-muted-foreground">
                      {a.kind === "patrol_missed"
                        ? t("alertMissed", { count: Number(a.data.streak ?? 0) })
                        : ((a.data.issues as PatrolIssue[] | undefined) ?? [])
                            .map((x) => t(`issue.${x}`))
                            .join(" · ")}{" "}
                      ·{" "}
                      {format.dateTime(new Date(a.createdAt), {
                        dateStyle: "medium",
                        timeStyle: "short",
                        timeZone: tz,
                      })}
                    </span>
                  </span>
                  {can("alerts.manage") ? (
                    <Button variant="secondary" icon={Check} onClick={() => void resolve(a.id)}>
                      {t("resolve")}
                    </Button>
                  ) : null}
                </Card>
              </li>
            ))}
          </ul>
        )
      ) : null}
    </>
  );
}

function Empty({ text }: { text: string }) {
  return (
    <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed bg-card px-6 py-12 text-center">
      <PartyPopper aria-hidden className="size-10 text-status-ok-fg" />
      <p className="text-lg font-semibold">{text}</p>
    </div>
  );
}
