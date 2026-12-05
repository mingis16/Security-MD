"use client";

import type { PatrolShiftDetail, UiStatus } from "@guardops/shared";
import { useFormatter, useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { FormError } from "@/components/ui/form-error";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusChip } from "@/components/ui/status-chip";
import { api, errorText } from "@/lib/api";
import { cn } from "@/lib/utils";

const DOT: Record<string, string> = {
  ON_TIME: "bg-status-ok-fg",
  LATE: "bg-status-warn-fg",
  MISSED: "bg-status-danger-fg",
  DUE: "bg-primary ring-2 ring-primary/40",
  UPCOMING: "bg-status-idle-border",
  NOT_COUNTED: "bg-transparent border border-dashed border-status-idle-fg",
};
const DOT_STATUSES = ["ON_TIME", "LATE", "MISSED", "DUE", "UPCOMING", "NOT_COUNTED"] as const;

export function completionTone(pct: number | null): UiStatus {
  if (pct === null) return "idle";
  return pct >= 90 ? "ok" : pct >= 70 ? "warn" : "danger";
}

/**
 * One shift's patrols (spec §10.6): a dot per round (green on time, amber late, red missed), then every
 * tick with time, problems reported, note, photo and voice note. Refused ticks are shown too.
 */
export function ShiftDetail({
  assignmentId,
  timezone,
}: {
  assignmentId: string;
  timezone: string;
}) {
  const t = useTranslations("patrols");
  const ta = useTranslations("attendance");
  const tc = useTranslations("common");
  const format = useFormatter();
  const [d, setD] = useState<PatrolShiftDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setD(null);
    api<PatrolShiftDetail>(`/v1/patrols/shifts/${assignmentId}`)
      .then(setD)
      .catch((err) => setError(errorText(err, tc("error"), tc("offline"))));
  }, [assignmentId, tc]);

  if (error) return <FormError message={error} />;
  if (!d) return <Skeleton className="h-64 w-full" />;
  const time = (iso: string) =>
    format.dateTime(new Date(iso), { timeStyle: "short", timeZone: timezone });

  return (
    <div data-testid="shift-detail" className="flex flex-col gap-4 rounded-lg border bg-card p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold">{d.shift.guardName}</h2>
        <span className="text-muted-foreground">
          {d.shift.siteName} · {time(d.shift.startAt)}–{time(d.shift.endAt)}
        </span>
        <StatusChip
          status={completionTone(d.shift.percent)}
          label={t("doneOf", { done: d.shift.completed, expected: d.shift.expected })}
        />
      </div>
      <ol aria-label={t("timeline")} className="flex flex-wrap gap-1.5">
        {d.timeline.map((dot) => (
          <li
            key={dot.slot}
            data-status={dot.status}
            title={`${time(dot.due)} · ${t(`dot.${dot.status}`)}`}
            className={cn("size-5 rounded-full", DOT[dot.status])}
          >
            <span className="sr-only">
              {time(dot.due)} {t(`dot.${dot.status}`)}
            </span>
          </li>
        ))}
      </ol>
      <ul className="flex flex-wrap gap-3 text-xs text-muted-foreground">
        {DOT_STATUSES.map((s) => (
          <li key={s} className="flex items-center gap-1">
            <span className={cn("inline-block size-3 rounded-full", DOT[s])} />
            {t(`dot.${s}`)}
          </li>
        ))}
      </ul>
      {d.logs.length ? (
        <ul className="flex flex-col divide-y">
          {d.logs.map((l) => (
            <li key={l.id} data-testid="patrol-log" className="flex flex-col gap-1 py-2">
              <span className="flex flex-wrap items-center gap-2">
                <span className="font-semibold tabular-nums">{time(l.time)}</span>
                <StatusChip
                  size="sm"
                  status={l.status === "ON_TIME" ? "ok" : l.status === "LATE" ? "warn" : "danger"}
                  label={t(`status.${l.status}`)}
                />
                {l.issues.map((i) => (
                  <StatusChip key={i} size="sm" status="danger" label={t(`issue.${i}`)} />
                ))}
              </span>
              {l.reasons.length ? (
                <span className="text-sm text-status-warn-fg">
                  {l.reasons.map((r) => ta(`reason.${r}` as never)).join(" · ")}
                </span>
              ) : null}
              {l.comment ? <p className="text-sm">“{l.comment}”</p> : null}
              <span className="flex flex-wrap items-center gap-3">
                {l.photoUrl ? (
                  <a href={l.photoUrl} target="_blank" rel="noreferrer">
                    <img src={l.photoUrl} alt={t("photo")} className="h-24 rounded-md border" />
                  </a>
                ) : null}
                {l.voiceUrl ? (
                  <audio controls preload="none" src={l.voiceUrl} aria-label={t("voice")} />
                ) : null}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-muted-foreground">{t("noTicks")}</p>
      )}
      <p className="text-xs text-muted-foreground">{t("mediaKept")}</p>
    </div>
  );
}
