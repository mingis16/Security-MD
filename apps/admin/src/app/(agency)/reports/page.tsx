"use client";

import { Download, FileSpreadsheet } from "lucide-react";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/field";
import { FormError } from "@/components/ui/form-error";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { api, downloadFile, errorText } from "@/lib/api";
import { useSession } from "@/lib/session";
import { cn } from "@/lib/utils";

const GROUPS = ["site", "client", "guard"] as const;
type Group = (typeof GROUPS)[number];

interface Row {
  key: string;
  name: string;
  shifts: number;
  worked: number;
  absent: number;
  onLeave: number;
  lateShifts: number;
  lateMinutes: number;
  hoursWorked: number;
  patrolPercent: number | null;
}

function localDate(d: Date, timeZone: string) {
  return new Intl.DateTimeFormat("en-CA", { timeZone }).format(d);
}

/** Money & reports → Reports (spec §12.2): attendance, lateness, patrols and hours for any dates. */
export default function ReportsPage() {
  const t = useTranslations("reports");
  const tc = useTranslations("common");
  const { session } = useSession();
  const tz = session!.company.timezone;
  const [from, setFrom] = useState(() => localDate(new Date(Date.now() - 6 * 86_400_000), tz));
  const [to, setTo] = useState(() => localDate(new Date(), tz));
  const [group, setGroup] = useState<Group>("site");
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const query = `from=${from}&to=${to}&groupBy=${group}`;

  const load = useCallback(() => {
    setRows(null);
    api<{ rows: Row[] }>(`/v1/reports/attendance?${query}`)
      .then((r) => {
        setRows(r.rows);
        setError(null);
      })
      .catch((e) => setError(errorText(e, tc("error"), tc("offline"))));
  }, [query, tc]);
  useEffect(load, [load]);

  const download = (format: "csv" | "xlsx") =>
    downloadFile(
      `/v1/reports/attendance?${query}&format=${format}`,
      `attendance-${group}-${from}-${to}.${format}`,
    ).catch((e) => setError(errorText(e, tc("error"), tc("offline"))));

  return (
    <>
      <PageHeader title={t("title")} description={t("body")} />
      <Card className="mb-4 flex flex-wrap items-end gap-3 p-4">
        <Field label={t("from")}>
          {({ inputId }) => (
            <Input
              id={inputId}
              type="date"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
            />
          )}
        </Field>
        <Field label={t("to")}>
          {({ inputId }) => (
            <Input id={inputId} type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          )}
        </Field>
        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-semibold">{t("groupBy")}</span>
          <div className="flex gap-1" role="tablist">
            {GROUPS.map((g) => (
              <button
                key={g}
                role="tab"
                aria-selected={group === g}
                onClick={() => setGroup(g)}
                className={cn(
                  "h-11 rounded-md px-4 text-sm font-medium",
                  group === g ? "bg-primary text-primary-foreground" : "bg-muted hover:bg-muted/70",
                )}
              >
                {t(`by_${g}`)}
              </button>
            ))}
          </div>
        </div>
        <div className="ml-auto flex gap-2">
          <Button variant="secondary" icon={Download} onClick={() => void download("csv")}>
            {t("csv")}
          </Button>
          <Button variant="secondary" icon={FileSpreadsheet} onClick={() => void download("xlsx")}>
            {t("xlsx")}
          </Button>
        </div>
      </Card>
      <FormError message={error} />
      <Card className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="border-b text-left text-muted-foreground">
            <tr>
              <th className="p-3 font-medium">{t(`by_${group}`)}</th>
              <th className="p-3 text-right font-medium">{t("shifts")}</th>
              <th className="p-3 text-right font-medium">{t("worked")}</th>
              <th className="p-3 text-right font-medium">{t("absent")}</th>
              <th className="p-3 text-right font-medium">{t("onLeave")}</th>
              <th className="p-3 text-right font-medium">{t("lateShifts")}</th>
              <th className="p-3 text-right font-medium">{t("lateMinutes")}</th>
              <th className="p-3 text-right font-medium">{t("hours")}</th>
              <th className="p-3 text-right font-medium">{t("patrols")}</th>
            </tr>
          </thead>
          <tbody>
            {rows === null && !error ? (
              <tr>
                <td colSpan={9} className="p-3">
                  <Skeleton className="h-24" />
                </td>
              </tr>
            ) : null}
            {rows?.length === 0 ? (
              <tr>
                <td colSpan={9} className="p-6 text-center text-muted-foreground">
                  {t("empty")}
                </td>
              </tr>
            ) : null}
            {rows?.map((r) => (
              <tr key={r.key} className="border-b last:border-0" data-testid="report-row">
                <td className="p-3 font-medium">{r.name}</td>
                <td className="p-3 text-right tabular-nums">{r.shifts}</td>
                <td className="p-3 text-right tabular-nums">{r.worked}</td>
                <td className="p-3 text-right tabular-nums">{r.absent}</td>
                <td className="p-3 text-right tabular-nums">{r.onLeave}</td>
                <td className="p-3 text-right tabular-nums">{r.lateShifts}</td>
                <td className="p-3 text-right tabular-nums">{r.lateMinutes}</td>
                <td className="p-3 text-right tabular-nums">{r.hoursWorked}</td>
                <td className="p-3 text-right tabular-nums">
                  {r.patrolPercent === null ? "—" : `${r.patrolPercent}%`}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </>
  );
}
