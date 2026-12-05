"use client";

import {
  TIME_SOURCES,
  VERIFICATION_REASONS,
  type TimeSource,
  type UiStatus,
  type VerificationReason,
} from "@guardops/shared";
import { Camera, CloudOff, ImageOff, LogIn, LogOut, PencilLine, Siren } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { FixTimes } from "@/components/checking/fix-times";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { FormError } from "@/components/ui/form-error";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusChip } from "@/components/ui/status-chip";
import { api, errorText } from "@/lib/api";

export interface ClockInItem {
  id: string;
  type: "CLOCK_IN" | "CLOCK_OUT" | "SOS";
  trustedTime: string;
  timeSource: string;
  serverReceivedAt: string;
  siteName: string | null;
  location: [number, number] | null;
  accuracyM: number | null;
  distanceM: number | null;
  wasOffline: boolean;
  livenessResult: string | null;
  decision: "accepted" | "flagged" | "rejected";
  score: number | null;
  reasons: string[];
  selfie: { status: "kept"; url: string } | { status: "deleted"; url: null } | null;
  assignmentId: string | null;
  sampled: boolean;
  qrResult: string | null;
  /** Latest manager check, if any. */
  review: "approved" | "rejected" | null;
}

const DECISION: Record<ClockInItem["decision"], UiStatus> = {
  accepted: "ok",
  flagged: "warn",
  rejected: "danger",
};
const isReason = (r: string): r is VerificationReason =>
  (VERIFICATION_REASONS as readonly string[]).includes(r);
const isSource = (r: string): r is TimeSource => (TIME_SOURCES as readonly string[]).includes(r);

/**
 * Guard profile → Clock-ins: newest first with the selfie, the decision, the reasons in plain words and
 * the manager's check. `canCorrect` shows "Fix times" (D-042: not supervisors; the API checks again).
 */
export function ClockIns({
  guardId,
  canCorrect = false,
}: {
  guardId: string;
  canCorrect?: boolean;
}) {
  const t = useTranslations("attendance");
  const tc = useTranslations("common");
  const format = useFormatter();
  const [fixing, setFixing] = useState<string | null>(null);
  const [items, setItems] = useState<ClockInItem[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    (before?: string) => {
      api<{ items: ClockInItem[]; nextBefore: string | null }>(
        `/v1/staff/${guardId}/attendance${before ? `?before=${encodeURIComponent(before)}` : ""}`,
      )
        .then((r) => {
          setItems((old) => (before && old ? [...old, ...r.items] : r.items));
          setNext(r.nextBefore);
        })
        .catch((err) => setError(errorText(err, tc("error"), tc("offline"))));
    },
    [guardId, tc],
  );
  useEffect(() => load(), [load]);

  if (!items) return error ? <FormError message={error} /> : <Skeleton className="h-40 w-full" />;
  if (!items.length) return <p className="text-muted-foreground">{t("none")}</p>;
  return (
    <div className="flex flex-col gap-3">
      <FormError message={error} />
      <ul className="flex flex-col gap-3">
        {items.map((e) => {
          const Icon = e.type === "SOS" ? Siren : e.type === "CLOCK_IN" ? LogIn : LogOut;
          return (
            <li key={e.id}>
              <Card className="flex gap-4 p-4" data-testid="clock-in">
                <div className="size-24 shrink-0 overflow-hidden rounded-md bg-muted">
                  {e.selfie?.status === "kept" ? (
                    <img
                      src={e.selfie.url}
                      alt={t("selfieAlt")}
                      className="size-full object-cover"
                    />
                  ) : (
                    <span
                      className="flex size-full flex-col items-center justify-center gap-1 text-center text-xs text-muted-foreground"
                      title={e.selfie ? t("selfieDeleted") : t("noSelfie")}
                    >
                      {e.selfie ? (
                        <ImageOff aria-hidden className="size-6" />
                      ) : (
                        <Camera aria-hidden className="size-6" />
                      )}
                      {e.selfie ? t("selfieDeleted") : t("noSelfie")}
                    </span>
                  )}
                </div>
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="flex items-center gap-1 font-semibold">
                      <Icon aria-hidden className="size-4" />
                      {t(`type.${e.type}`)}
                    </span>
                    <StatusChip
                      size="sm"
                      status={DECISION[e.decision]}
                      label={t(`decision.${e.decision}`)}
                    />
                    {e.review ? (
                      <StatusChip
                        size="sm"
                        status={e.review === "approved" ? "ok" : "danger"}
                        label={t(`review.${e.review}`)}
                      />
                    ) : e.decision === "flagged" || e.sampled ? (
                      <span className="text-xs text-muted-foreground">{t("review.waiting")}</span>
                    ) : null}
                    {e.sampled ? (
                      <span className="text-xs text-muted-foreground">{t("sampled")}</span>
                    ) : null}
                    {e.wasOffline ? (
                      <span className="flex items-center gap-1 text-xs text-muted-foreground">
                        <CloudOff aria-hidden className="size-3.5" />
                        {t("offline")}
                      </span>
                    ) : null}
                  </div>
                  <p className="text-sm">
                    {format.dateTime(new Date(e.trustedTime), {
                      dateStyle: "medium",
                      timeStyle: "short",
                    })}
                    {e.siteName ? ` · ${e.siteName}` : ""}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {[
                      isSource(e.timeSource) ? t(`time.${e.timeSource}`) : e.timeSource,
                      e.distanceM !== null
                        ? e.distanceM > 0
                          ? t("distance", { meters: Math.round(e.distanceM) })
                          : t("inside")
                        : null,
                      e.accuracyM !== null
                        ? t("accuracy", { meters: Math.round(e.accuracyM) })
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                  {e.reasons.length ? (
                    <ul className="list-inside list-disc text-sm text-status-warn-fg">
                      {e.reasons.map((r) => (
                        <li key={r}>{isReason(r) ? t(`reason.${r}`) : r}</li>
                      ))}
                    </ul>
                  ) : null}
                  {canCorrect && e.assignmentId && e.type !== "SOS" ? (
                    <div>
                      <Button
                        variant="ghost"
                        size="sm"
                        icon={PencilLine}
                        aria-expanded={fixing === e.id}
                        onClick={() => setFixing((f) => (f === e.id ? null : e.id))}
                      >
                        {t("fixTimes")}
                      </Button>
                    </div>
                  ) : null}
                </div>
              </Card>
              {fixing === e.id && e.assignmentId ? (
                <div className="mt-2">
                  <FixTimes assignmentId={e.assignmentId} />
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
      {next ? (
        <div>
          <Button variant="secondary" onClick={() => load(next)}>
            {t("more")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
