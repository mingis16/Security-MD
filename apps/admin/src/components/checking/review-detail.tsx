"use client";

import {
  type GeoPolygon,
  type Position,
  TIME_SOURCES,
  type TimeSource,
  VERIFICATION_REASONS,
  type VerificationReason,
} from "@guardops/shared";
import { Camera, Check, ImageOff, X } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import { useEffect, useMemo, useState } from "react";
import { SiteMap } from "@/components/map/site-map";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/field";
import { FormError } from "@/components/ui/form-error";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusChip } from "@/components/ui/status-chip";
import { api, ApiError, errorText } from "@/lib/api";

type Photo = { status: "kept"; url: string } | { status: "deleted"; url: null } | null;

export interface EventDetail {
  id: string;
  type: "CLOCK_IN" | "CLOCK_OUT" | "SOS";
  trustedTime: string;
  timeSource: string;
  clientTime: string | null;
  guardId: string;
  guardName: string;
  badgeNumber: string;
  siteName: string | null;
  boundary: GeoPolygon | null;
  location: Position | null;
  accuracyM: number | null;
  distanceM: number | null;
  wasOffline: boolean;
  livenessResult: string | null;
  decision: "accepted" | "flagged" | "rejected";
  score: number | null;
  reasons: string[];
  sampled: boolean;
  selfie: Photo;
  referencePhoto: Photo;
  shift: { startAt: string; endAt: string } | null;
  reviews: {
    id: string;
    outcome: "approved" | "rejected";
    note: string | null;
    createdAt: string;
    reviewerName: string | null;
  }[];
}

export const isReason = (r: string): r is VerificationReason =>
  (VERIFICATION_REASONS as readonly string[]).includes(r);
const isSource = (r: string): r is TimeSource => (TIME_SOURCES as readonly string[]).includes(r);

/** Tells the menu badge to refresh after something was checked. */
export function checkingChanged() {
  window.dispatchEvent(new Event("guardops:checking-changed"));
}

function PhotoBox({ photo, label, empty }: { photo: Photo; label: string; empty: string }) {
  return (
    <figure className="flex flex-col gap-1.5">
      <figcaption className="text-sm font-semibold">{label}</figcaption>
      <div className="aspect-square w-full overflow-hidden rounded-md bg-muted">
        {photo?.status === "kept" ? (
          <img src={photo.url} alt={label} className="size-full object-cover" />
        ) : (
          <span className="flex size-full flex-col items-center justify-center gap-2 p-2 text-center text-sm text-muted-foreground">
            {photo ? (
              <ImageOff aria-hidden className="size-8" />
            ) : (
              <Camera aria-hidden className="size-8" />
            )}
            {empty}
          </span>
        )}
      </div>
    </figure>
  );
}

/**
 * One clock-in to check (spec §9.7): the clock-in photo beside the registered one, the map with the
 * site boundary and where the guard was, the reasons in plain words, and approve / refuse (with a reason).
 */
export function ReviewDetail({ eventId, onDone }: { eventId: string; onDone: () => void }) {
  const t = useTranslations("checking");
  const ta = useTranslations("attendance");
  const tc = useTranslations("common");
  const format = useFormatter();
  const [d, setD] = useState<EventDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [noteError, setNoteError] = useState<string | undefined>();
  const [busy, setBusy] = useState<"approved" | "rejected" | null>(null);

  useEffect(() => {
    setD(null);
    setError(null);
    setNote("");
    setNoteError(undefined);
    api<EventDetail>(`/v1/attendance/events/${eventId}`)
      .then(setD)
      .catch((err) => setError(errorText(err, tc("error"), tc("offline"))));
  }, [eventId, tc]);

  const points = useMemo(
    () => (d?.location ? [{ id: "guard", label: t("guardHere"), position: d.location }] : []),
    [d?.location, t],
  );

  const decide = async (outcome: "approved" | "rejected") => {
    setNoteError(undefined);
    setError(null);
    if (outcome === "rejected" && note.trim().length < 3) {
      setNoteError(t("noteHint"));
      return;
    }
    setBusy(outcome);
    try {
      await api(`/v1/attendance/events/${eventId}/review`, {
        method: "POST",
        body: { outcome, note: note.trim() || undefined },
      });
      checkingChanged();
      onDone();
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors.note) setNoteError(err.fieldErrors.note);
      else setError(errorText(err, tc("error"), tc("offline")));
    } finally {
      setBusy(null);
    }
  };

  if (!d) return error ? <FormError message={error} /> : <Skeleton className="h-96 w-full" />;
  const time = (iso: string) =>
    format.dateTime(new Date(iso), { dateStyle: "medium", timeStyle: "short" });
  const hhmm = (iso: string) => format.dateTime(new Date(iso), { timeStyle: "short" });

  return (
    <Card className="flex flex-col gap-5 p-5" data-testid="review-detail">
      <div>
        <h2 className="text-xl font-bold">
          {d.guardName} <span className="text-muted-foreground">#{d.badgeNumber}</span>
        </h2>
        <p className="text-muted-foreground">
          {ta(`type.${d.type}`)} · {time(d.trustedTime)} · {d.siteName ?? t("noSite")}
        </p>
        {d.shift ? (
          <p className="text-sm text-muted-foreground">
            {t("shift", { start: hhmm(d.shift.startAt), end: hhmm(d.shift.endAt) })}
          </p>
        ) : null}
      </div>

      <div className="grid grid-cols-2 gap-3">
        <PhotoBox
          photo={d.selfie}
          label={t("selfie")}
          empty={d.selfie ? ta("selfieDeleted") : ta("noSelfie")}
        />
        <PhotoBox photo={d.referencePhoto} label={t("registered")} empty={t("noRegistered")} />
      </div>

      <section className="flex flex-col gap-1.5">
        <h3 className="text-sm font-semibold">{t("where")}</h3>
        {d.location || d.boundary ? (
          <SiteMap
            boundary={d.boundary}
            radiusM={null}
            focus={d.location}
            points={points}
            className="h-64"
          />
        ) : null}
        <p className="text-sm text-muted-foreground">
          {d.location
            ? [
                d.distanceM !== null
                  ? d.distanceM > 0
                    ? ta("distance", { meters: Math.round(d.distanceM) })
                    : ta("inside")
                  : null,
                d.accuracyM !== null ? ta("accuracy", { meters: Math.round(d.accuracyM) }) : null,
              ]
                .filter(Boolean)
                .join(" · ")
            : t("noLocation")}
        </p>
      </section>

      <section className="flex flex-col gap-1.5">
        <h3 className="text-sm font-semibold">{t("why")}</h3>
        <div className="flex flex-wrap gap-2">
          {d.sampled ? <StatusChip size="sm" status="idle" label={ta("sampled")} /> : null}
          {d.score !== null ? (
            <span className="text-sm text-muted-foreground">{t("score", { score: d.score })}</span>
          ) : null}
        </div>
        {d.reasons.length ? (
          <ul className="list-inside list-disc text-status-warn-fg">
            {d.reasons.map((r) => (
              <li key={r}>{isReason(r) ? ta(`reason.${r}`) : r}</li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">{t("noReasons")}</p>
        )}
      </section>

      <section className="flex flex-col gap-1 text-sm text-muted-foreground">
        <h3 className="font-semibold text-foreground">{t("details")}</h3>
        <p>{isSource(d.timeSource) ? ta(`time.${d.timeSource}`) : d.timeSource}</p>
        {d.clientTime ? (
          <p>
            {t("phoneTime")}: {time(d.clientTime)}
          </p>
        ) : null}
        {d.livenessResult ? (
          <p>
            {t("challenge")}:{" "}
            {d.livenessResult === "passed" ? t("challengePassed") : t("challengeFailed")}
          </p>
        ) : null}
        {d.wasOffline ? <p>{ta("offline")}</p> : null}
      </section>

      {d.reviews.length ? (
        <section className="flex flex-col gap-1.5">
          <h3 className="text-sm font-semibold">{t("history")}</h3>
          <ul className="flex flex-col gap-1 text-sm">
            {d.reviews.map((r) => (
              <li key={r.id}>
                <StatusChip
                  size="sm"
                  status={r.outcome === "approved" ? "ok" : "danger"}
                  label={ta(`review.${r.outcome}`)}
                />{" "}
                {r.reviewerName ?? ""} · {time(r.createdAt)}
                {r.note ? ` — ${r.note}` : ""}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {d.decision !== "rejected" && d.type !== "SOS" ? (
        <div className="flex flex-col gap-3 border-t pt-4">
          <Field label={t("note")} hint={t("noteHint")} error={noteError}>
            {({ inputId, describedBy, invalid }) => (
              <Input
                id={inputId}
                aria-describedby={describedBy}
                aria-invalid={invalid}
                value={note}
                maxLength={500}
                placeholder={t("notePlaceholder")}
                onChange={(e) => setNote(e.target.value)}
              />
            )}
          </Field>
          <FormError message={error} />
          <div className="flex flex-wrap gap-2">
            <Button
              variant="success"
              icon={Check}
              loading={busy === "approved"}
              disabled={busy !== null}
              onClick={() => void decide("approved")}
            >
              {t("approve")}
            </Button>
            <Button
              variant="danger"
              icon={X}
              loading={busy === "rejected"}
              disabled={busy !== null}
              onClick={() => void decide("rejected")}
            >
              {t("reject")}
            </Button>
          </div>
        </div>
      ) : null}
    </Card>
  );
}
