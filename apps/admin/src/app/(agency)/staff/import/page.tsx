"use client";

import { MAX_IMPORT_ROWS } from "@guardops/shared";
import {
  ArrowLeft,
  CircleCheck,
  Download,
  FileSpreadsheet,
  Play,
  RotateCcw,
  Upload,
} from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { FormError } from "@/components/ui/form-error";
import { PageHeader } from "@/components/ui/page-header";
import { StatusChip } from "@/components/ui/status-chip";
import { api, apiUpload, downloadFile, errorText } from "@/lib/api";

interface ImportJob {
  id: string;
  status: "previewed" | "queued" | "running" | "done" | "failed" | "cancelled";
  fileName: string;
  totalRows: number;
  validRows: number;
  summary: {
    newStaff: number;
    updatedStaff: number;
    withSalary: number;
    canSetPay: boolean;
    salaryIgnored: boolean;
    unknownColumns: string[];
  };
  processed: number;
  createdCount: number;
  updatedCount: number;
  failedCount: number;
  errorCount: number;
  errors: { row: number; column?: string; message: string }[];
  sample: {
    fullName: string;
    badgeNumber: string;
    phone: string | null;
    siteName?: string | null;
  }[];
}

const ACCEPT =
  ".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/**
 * Staff → Import (spec §12.6): 1 download the template, 2 upload, 3 check the preview, 4 import.
 * Nothing is saved until "Import"; the import then runs in the background with live progress.
 */
export default function ImportPage() {
  const t = useTranslations("import");
  const tc = useTranslations("common");
  const ts = useTranslations("staff");
  const [job, setJob] = useState<ImportJob | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [drag, setDrag] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  // Poll while the import runs.
  useEffect(() => {
    if (!job || (job.status !== "queued" && job.status !== "running")) return;
    const id = setInterval(() => {
      api<ImportJob>(`/v1/staff/imports/${job.id}`)
        .then(setJob)
        .catch(() => undefined);
    }, 1500);
    return () => clearInterval(id);
  }, [job]);

  async function upload(file: File) {
    setBusy(true);
    setError(null);
    try {
      setJob(await apiUpload<ImportJob>("/v1/staff/imports", file));
    } catch (err) {
      setError(errorText(err, tc("error"), tc("offline")));
    } finally {
      setBusy(false);
    }
  }

  async function run() {
    if (!job) return;
    setBusy(true);
    setError(null);
    try {
      setJob(await api<ImportJob>(`/v1/staff/imports/${job.id}/run`, { method: "POST" }));
    } catch (err) {
      setError(errorText(err, tc("error"), tc("offline")));
    } finally {
      setBusy(false);
    }
  }

  async function startOver() {
    if (job?.status === "previewed")
      await api(`/v1/staff/imports/${job.id}`, { method: "DELETE" }).catch(() => undefined);
    setJob(null);
    setError(null);
  }

  const step = !job ? 2 : job.status === "previewed" ? 3 : 4;
  const pct = job && job.validRows ? Math.round((job.processed / job.validRows) * 100) : 0;

  return (
    <div className="max-w-4xl">
      <Link
        href="/staff"
        className="mb-4 inline-flex items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground [&_svg]:size-4"
      >
        <ArrowLeft aria-hidden />
        {ts("title")}
      </Link>
      <PageHeader title={t("title")} description={t("body", { max: MAX_IMPORT_ROWS })} />
      <ol className="mb-6 flex flex-wrap gap-2 text-sm" aria-label={t("steps")}>
        {[t("step1"), t("step2"), t("step3"), t("step4")].map((s, i) => (
          <li
            key={s}
            aria-current={step === i + 1 ? "step" : undefined}
            className={`rounded-full border px-3 py-1 ${step === i + 1 ? "border-primary bg-primary text-primary-foreground" : step > i + 1 ? "bg-muted" : ""}`}
          >
            {i + 1}. {s}
          </li>
        ))}
      </ol>
      <FormError message={error} />

      {!job ? (
        <div className="flex flex-col gap-4">
          <Card>
            <CardHeader>
              <CardTitle>{t("templateTitle")}</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <p className="text-muted-foreground">{t("templateBody")}</p>
              <div>
                <Button
                  variant="secondary"
                  icon={Download}
                  onClick={() =>
                    void downloadFile(
                      "/v1/staff/imports/template.csv",
                      "staff-import-template.csv",
                    ).catch((err) => setError(errorText(err, tc("error"), tc("offline"))))
                  }
                >
                  {t("downloadTemplate")}
                </Button>
              </div>
            </CardContent>
          </Card>
          <div
            role="button"
            tabIndex={0}
            onClick={() => input.current?.click()}
            onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && input.current?.click()}
            onDragOver={(e) => {
              e.preventDefault();
              setDrag(true);
            }}
            onDragLeave={() => setDrag(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDrag(false);
              const f = e.dataTransfer.files[0];
              if (f) void upload(f);
            }}
            className={`flex cursor-pointer flex-col items-center gap-3 rounded-lg border-2 border-dashed p-12 text-center ${drag ? "border-primary bg-muted" : ""}`}
          >
            <Upload aria-hidden className="size-10 text-muted-foreground" />
            <p className="text-lg font-semibold">{busy ? t("reading") : t("drop")}</p>
            <p className="text-sm text-muted-foreground">{t("types")}</p>
            <input
              ref={input}
              type="file"
              accept={ACCEPT}
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void upload(f);
                e.target.value = "";
              }}
            />
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <FileSpreadsheet aria-hidden className="size-5" />
                {job.fileName}
              </CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <div className="grid gap-3 sm:grid-cols-4">
                <Stat label={t("rows")} value={job.totalRows} />
                <Stat label={t("new")} value={job.summary.newStaff} />
                <Stat label={t("updated")} value={job.summary.updatedStaff} />
                <Stat label={t("problems")} value={job.errorCount} warn={job.errorCount > 0} />
              </div>
              {job.summary.salaryIgnored ? (
                <StatusChip status="warn" label={t("salaryIgnored")} />
              ) : null}
              {job.summary.withSalary > 0 && !job.summary.salaryIgnored ? (
                <p className="text-sm text-muted-foreground">
                  {t("withSalary", { count: job.summary.withSalary })}
                </p>
              ) : null}
              {job.summary.unknownColumns.length ? (
                <p className="text-sm text-muted-foreground">
                  {t("unknownColumns", { columns: job.summary.unknownColumns.join(", ") })}
                </p>
              ) : null}
            </CardContent>
          </Card>

          {job.status === "previewed" && job.sample.length ? (
            <Card>
              <CardHeader>
                <CardTitle>{t("sample")}</CardTitle>
              </CardHeader>
              <CardContent className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="text-muted-foreground">
                    <tr>
                      <th className="py-2 pr-4">{ts("name")}</th>
                      <th className="py-2 pr-4">{ts("badge")}</th>
                      <th className="py-2 pr-4">{ts("phone")}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {job.sample.map((r) => (
                      <tr key={r.badgeNumber}>
                        <td className="py-2 pr-4">{r.fullName}</td>
                        <td className="py-2 pr-4 font-mono">{r.badgeNumber}</td>
                        <td className="py-2 pr-4">{r.phone ?? "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </CardContent>
            </Card>
          ) : null}

          {job.errorCount > 0 ? (
            <Card>
              <CardHeader>
                <CardTitle>{t("problemsTitle", { count: job.errorCount })}</CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-3">
                <p className="text-sm text-muted-foreground">{t("problemsBody")}</p>
                <ul className="max-h-80 divide-y overflow-y-auto rounded-md border text-sm">
                  {job.errors.map((e, i) => (
                    <li key={i} className="flex gap-3 px-3 py-2">
                      <span className="w-16 shrink-0 font-semibold">{t("row", { n: e.row })}</span>
                      {e.column ? (
                        <span className="w-32 shrink-0 text-muted-foreground">{e.column}</span>
                      ) : null}
                      <span>{e.message}</span>
                    </li>
                  ))}
                </ul>
                <div>
                  <Button
                    variant="secondary"
                    icon={Download}
                    onClick={() =>
                      void downloadFile(
                        `/v1/staff/imports/${job.id}/errors.csv`,
                        "import-problems.csv",
                      ).catch((err) => setError(errorText(err, tc("error"), tc("offline"))))
                    }
                  >
                    {t("downloadProblems")}
                  </Button>
                </div>
              </CardContent>
            </Card>
          ) : null}

          {job.status === "previewed" ? (
            <div className="flex flex-wrap gap-2">
              <Button
                size="lg"
                icon={Play}
                loading={busy}
                disabled={job.validRows === 0}
                onClick={() => void run()}
              >
                {t("run", { count: job.validRows })}
              </Button>
              <Button size="lg" variant="ghost" icon={RotateCcw} onClick={() => void startOver()}>
                {t("another")}
              </Button>
            </div>
          ) : (
            <Card>
              <CardContent className="flex flex-col gap-3 pt-6" aria-live="polite">
                {job.status === "done" ? (
                  <p className="flex items-center gap-2 text-lg font-semibold">
                    <CircleCheck aria-hidden className="size-6 text-status-ok-fg" />
                    {t("done", { created: job.createdCount, updated: job.updatedCount })}
                  </p>
                ) : job.status === "failed" ? (
                  <p className="font-semibold text-status-danger-fg">{t("failed")}</p>
                ) : (
                  <p className="font-semibold">
                    {t("running", { done: job.processed, total: job.validRows })}
                  </p>
                )}
                <div
                  className="h-3 w-full overflow-hidden rounded-full bg-muted"
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={pct}
                >
                  <div className="h-full bg-primary transition-all" style={{ width: `${pct}%` }} />
                </div>
                {job.failedCount ? (
                  <p className="text-sm text-status-warn-fg">
                    {t("someFailed", { count: job.failedCount })}
                  </p>
                ) : null}
                {job.status === "done" || job.status === "failed" ? (
                  <div className="flex gap-2">
                    <Link href="/staff">
                      <Button>{t("seeStaff")}</Button>
                    </Link>
                    <Button variant="ghost" icon={RotateCcw} onClick={() => setJob(null)}>
                      {t("another")}
                    </Button>
                  </div>
                ) : null}
              </CardContent>
            </Card>
          )}
        </div>
      )}
    </div>
  );
}

function Stat({ label, value, warn }: { label: string; value: number; warn?: boolean }) {
  return (
    <div className="rounded-md border p-3">
      <p className="text-sm text-muted-foreground">{label}</p>
      <p className={`text-2xl font-bold tabular-nums ${warn ? "text-status-warn-fg" : ""}`}>
        {value.toLocaleString()}
      </p>
    </div>
  );
}
