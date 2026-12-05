"use client";

import { CORRECTION_KINDS, type CorrectionKind } from "@guardops/shared";
import { Save } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/field";
import { FormError, FormSuccess } from "@/components/ui/form-error";
import { Skeleton } from "@/components/ui/skeleton";
import { api, ApiError, errorText } from "@/lib/api";

interface Side {
  time: string;
  source: "event" | "correction";
}
interface ShiftAttendance {
  startAt: string;
  endAt: string;
  clockIn: Side | null;
  clockOut: Side | null;
  original: { clockIn: string | null; clockOut: string | null };
  lateMinutes: number | null;
  earlyLeaveMinutes: number | null;
  corrections: {
    id: string;
    kind: CorrectionKind;
    correctedTime: string | null;
    reason: string;
    createdAt: string;
    createdByName?: string | null;
  }[];
}

/** `datetime-local` value in the browser's time zone. */
function toLocalInput(iso: string) {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * "Fix times" for one shift (D-042: OWNER/ADMIN/OPS_MANAGER only). Shows the times from the app beside the
 * times used for pay; a fix is saved next to the guard's clock-ins (never over them), always with a reason.
 */
export function FixTimes({
  assignmentId,
  onSaved,
}: {
  assignmentId: string;
  onSaved?: () => void;
}) {
  const t = useTranslations("checking.fix");
  const tc = useTranslations("common");
  const format = useFormatter();
  const [data, setData] = useState<ShiftAttendance | null>(null);
  const [kind, setKind] = useState<CorrectionKind>("set_in");
  const [time, setTime] = useState("");
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    api<ShiftAttendance>(`/v1/assignments/${assignmentId}/attendance`)
      .then((d) => {
        setData(d);
        setTime((old) => old || toLocalInput(d.original.clockIn ?? d.startAt));
      })
      .catch((err) => setError(errorText(err, tc("error"), tc("offline"))));
  }, [assignmentId, tc]);
  useEffect(() => load(), [load]);

  const save = async () => {
    setErrors({});
    setError(null);
    setDone(null);
    setBusy(true);
    try {
      await api(`/v1/assignments/${assignmentId}/corrections`, {
        method: "POST",
        body: {
          kind,
          time: kind.startsWith("set_") && time ? new Date(time).toISOString() : null,
          reason: reason.trim(),
        },
      });
      setReason("");
      setDone(tc("saved"));
      load();
      onSaved?.();
    } catch (err) {
      if (err instanceof ApiError && Object.keys(err.fieldErrors).length)
        setErrors(err.fieldErrors);
      else setError(errorText(err, tc("error"), tc("offline")));
    } finally {
      setBusy(false);
    }
  };

  if (!data) return error ? <FormError message={error} /> : <Skeleton className="h-40 w-full" />;
  const when = (iso: string | null | undefined) =>
    iso ? format.dateTime(new Date(iso), { dateStyle: "medium", timeStyle: "short" }) : t("none");
  const rows: { key: "in" | "out"; original: string | null; final: Side | null }[] = [
    { key: "in", original: data.original.clockIn, final: data.clockIn },
    { key: "out", original: data.original.clockOut, final: data.clockOut },
  ];

  return (
    <Card className="flex flex-col gap-4 p-4" data-testid="fix-times">
      <div>
        <h3 className="font-semibold">{t("title")}</h3>
        <p className="text-sm text-muted-foreground">{t("body")}</p>
      </div>
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-muted-foreground">
            <th className="py-1 pr-2 font-medium" />
            <th className="py-1 pr-2 font-medium">{t("original")}</th>
            <th className="py-1 font-medium">{t("final")}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key} className="border-t">
              <th className="py-2 pr-2 text-left font-semibold">{t(r.key)}</th>
              <td className="py-2 pr-2">{when(r.original)}</td>
              <td className="py-2">
                {when(r.final?.time)}
                {r.final?.source === "correction" ? (
                  <span className="ml-2 rounded bg-status-warn-bg px-1.5 py-0.5 text-xs font-semibold text-status-warn-fg">
                    {t("corrected")}
                  </span>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="text-sm text-muted-foreground">
        {[
          data.lateMinutes ? t("late", { minutes: data.lateMinutes }) : null,
          data.earlyLeaveMinutes ? t("early", { minutes: data.earlyLeaveMinutes }) : null,
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>

      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={t("action")}>
          {({ inputId }) => (
            <select
              id={inputId}
              className="h-11 rounded-md border border-input bg-card px-3"
              value={kind}
              onChange={(e) => {
                const k = e.target.value as CorrectionKind;
                setKind(k);
                if (k === "set_out") setTime(toLocalInput(data.original.clockOut ?? data.endAt));
                if (k === "set_in") setTime(toLocalInput(data.original.clockIn ?? data.startAt));
              }}
            >
              {CORRECTION_KINDS.map((k) => (
                <option key={k} value={k}>
                  {t(`kind.${k}`)}
                </option>
              ))}
            </select>
          )}
        </Field>
        {kind.startsWith("set_") ? (
          <Field label={t("time")} error={errors.time}>
            {({ inputId, describedBy, invalid }) => (
              <Input
                id={inputId}
                type="datetime-local"
                aria-describedby={describedBy}
                aria-invalid={invalid}
                value={time}
                onChange={(e) => setTime(e.target.value)}
              />
            )}
          </Field>
        ) : null}
      </div>
      <Field label={t("reason")} hint={t("reasonHint")} error={errors.reason}>
        {({ inputId, describedBy, invalid }) => (
          <Input
            id={inputId}
            aria-describedby={describedBy}
            aria-invalid={invalid}
            value={reason}
            maxLength={500}
            onChange={(e) => setReason(e.target.value)}
          />
        )}
      </Field>
      <FormError message={error} />
      <FormSuccess message={done} />
      <div>
        <Button icon={Save} loading={busy} onClick={() => void save()}>
          {t("save")}
        </Button>
      </div>

      {data.corrections.length ? (
        <section className="flex flex-col gap-1">
          <h4 className="text-sm font-semibold">{t("history")}</h4>
          <ul className="flex flex-col gap-1 text-sm text-muted-foreground">
            {data.corrections.map((c) => (
              <li key={c.id}>
                {when(c.createdAt)} · {t(`kind.${c.kind}`)}
                {c.correctedTime ? ` → ${when(c.correctedTime)}` : ""} — {c.reason}
                {c.createdByName ? ` (${c.createdByName})` : ""}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </Card>
  );
}
