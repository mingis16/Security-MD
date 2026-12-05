"use client";

import type { UiStatus } from "@guardops/shared";
import { Check, ImageOff, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/field";
import { FormError } from "@/components/ui/form-error";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusChip } from "@/components/ui/status-chip";
import { api, ApiError, errorText } from "@/lib/api";
import { checkingChanged } from "./review-detail";

type Photo = { status: "kept"; url: string } | { status: "deleted"; url: null } | null;
type Status = "none" | "pending" | "approved" | "rejected";
interface RefPhoto {
  status: Status;
  updatedAt: string | null;
  approved: Photo;
  pending: Photo;
}

const CHIP: Record<Status, UiStatus> = {
  none: "idle",
  pending: "warn",
  approved: "ok",
  rejected: "danger",
};

/**
 * A guard's registered face photo (D-041): the one in use, and a new one waiting for a manager to say
 * "It's them". `canReview` shows the approve / refuse buttons.
 */
export function ReferencePhoto({
  guardId,
  canReview,
  title,
  onDone,
}: {
  guardId: string;
  canReview: boolean;
  /** Shown above the photos (e.g. the guard's name on the checking page). */
  title?: string;
  onDone?: () => void;
}) {
  const t = useTranslations("checking.photos");
  const tc = useTranslations("common");
  const [data, setData] = useState<RefPhoto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [noteError, setNoteError] = useState<string | undefined>();
  const [busy, setBusy] = useState<"approved" | "rejected" | null>(null);

  const load = useCallback(() => {
    api<RefPhoto>(`/v1/staff/${guardId}/reference-photo`)
      .then(setData)
      .catch((err) => setError(errorText(err, tc("error"), tc("offline"))));
  }, [guardId, tc]);
  useEffect(() => load(), [load]);

  const decide = async (outcome: "approved" | "rejected") => {
    setNoteError(undefined);
    setError(null);
    if (outcome === "rejected" && note.trim().length < 3) {
      setNoteError(t("rejectHint"));
      return;
    }
    setBusy(outcome);
    try {
      await api(`/v1/staff/${guardId}/reference-photo/review`, {
        method: "POST",
        body: { outcome, note: note.trim() || undefined },
      });
      setNote("");
      checkingChanged();
      load();
      onDone?.();
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors.note) setNoteError(err.fieldErrors.note);
      else setError(errorText(err, tc("error"), tc("offline")));
    } finally {
      setBusy(null);
    }
  };

  if (!data) return error ? <FormError message={error} /> : <Skeleton className="h-48 w-full" />;
  const shown: { key: string; label: string; photo: Photo }[] = [
    ...(data.approved ? [{ key: "current", label: t("current"), photo: data.approved }] : []),
    ...(data.pending ? [{ key: "waiting", label: t("waiting"), photo: data.pending }] : []),
  ];
  return (
    <Card className="flex flex-col gap-4 p-4" data-testid="reference-photo">
      <div className="flex flex-wrap items-center gap-2">
        {title ? <h3 className="font-semibold">{title}</h3> : null}
        <StatusChip size="sm" status={CHIP[data.status]} label={t(`status.${data.status}`)} />
      </div>
      {shown.length ? (
        <div className="flex flex-wrap gap-4">
          {shown.map((s) => (
            <figure key={s.key} className="flex w-40 flex-col gap-1.5">
              <div className="aspect-square overflow-hidden rounded-md bg-muted">
                {s.photo?.status === "kept" ? (
                  <img src={s.photo.url} alt={s.label} className="size-full object-cover" />
                ) : (
                  <span className="flex size-full items-center justify-center text-muted-foreground">
                    <ImageOff aria-hidden className="size-8" />
                  </span>
                )}
              </div>
              <figcaption className="text-sm text-muted-foreground">{s.label}</figcaption>
            </figure>
          ))}
        </div>
      ) : (
        <p className="text-muted-foreground">{t("none")}</p>
      )}
      {canReview && data.status === "pending" ? (
        <div className="flex flex-col gap-3">
          <p className="text-sm text-muted-foreground">{t("body")}</p>
          <Field label={tc("reason")} hint={t("rejectHint")} error={noteError}>
            {({ inputId, describedBy, invalid }) => (
              <Input
                id={inputId}
                aria-describedby={describedBy}
                aria-invalid={invalid}
                value={note}
                maxLength={500}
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
      ) : (
        <FormError message={error} />
      )}
    </Card>
  );
}
