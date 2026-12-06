"use client";

import {
  ChevronLeft,
  ChevronRight,
  Download,
  FileSpreadsheet,
  Lock,
  MessageCircleQuestion,
  Search,
  Send,
} from "lucide-react";
import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/field";
import { FormError, FormSuccess } from "@/components/ui/form-error";
import { PageHeader } from "@/components/ui/page-header";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusChip } from "@/components/ui/status-chip";
import { api, downloadFile, errorText } from "@/lib/api";
import { showMoney } from "@/lib/money";
import { monthKey, monthLabel, type PayList, type PayRow, shiftMonth } from "@/lib/pay";
import { useSession } from "@/lib/session";
import { cn } from "@/lib/utils";

const SHOW = ["all", "warn", "problem", "estimate"] as const;
type Show = (typeof SHOW)[number];

interface Preview {
  period: string;
  status: "open" | "locked";
  closableFrom: string;
  closable: boolean;
  totals: {
    staff: number;
    paid: number;
    problems: number;
    netMinor: string;
    pendingShifts: number;
  };
  reconciliation: {
    matched: number;
    mismatched: { userId: string; fullName: string }[];
    missing: { userId: string; fullName: string }[];
    queued: number;
  };
  problems: { userId: string; fullName: string }[];
}

interface Question {
  id: string;
  fullName: string;
  badgeNumber: string | null;
  period: string;
  message: string;
  createdAt: string;
}

function RowChips({ r }: { r: PayRow }) {
  const t = useTranslations("payroll");
  return (
    <span className="flex flex-wrap gap-1">
      {r.workingOut ? <StatusChip status="idle" size="sm" label={t("workingOut")} /> : null}
      {r.ok === false ? <StatusChip status="danger" size="sm" label={t("problem")} /> : null}
      {r.capped ? <StatusChip status="danger" size="sm" label={t("capped")} /> : null}
      {!r.capped && r.warn ? <StatusChip status="warn" size="sm" label={t("warn")} /> : null}
      {r.estimate && r.ok !== false && !r.workingOut ? (
        <StatusChip status="idle" size="sm" label={t("estimate")} />
      ) : null}
    </span>
  );
}

function CloseMonth({ period, onDone }: { period: string; onDone: (n: number) => void }) {
  const t = useTranslations("payroll");
  const tc = useTranslations("common");
  const { session } = useSession();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<Preview>(`/v1/pay/periods/${period}/preview`)
      .then(setPreview)
      .catch((e) => setError(errorText(e, tc("error"), tc("offline"))));
  }, [period, tc]);
  const close = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ payslips: number }>(`/v1/pay/periods/${period}/lock`, {
        method: "POST",
        body: { confirm: true },
      });
      onDone(r.payslips);
    } catch (e) {
      setError(errorText(e, tc("error"), tc("offline")));
    } finally {
      setBusy(false);
    }
  };
  if (!preview) return error ? <FormError message={error} /> : <Skeleton className="h-32" />;
  const r = preview.reconciliation;
  return (
    <Card className="border-status-warn-border">
      <CardHeader>
        <CardTitle>
          {t("closeTitle", { month: monthLabel(period, session!.company.locale) })}
        </CardTitle>
        <p className="text-sm text-muted-foreground">{t("closeBody")}</p>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <p className="text-2xl font-bold tabular-nums">
          {showMoney(preview.totals.netMinor, session!.company.currency, session!.company.locale)}
        </p>
        <ul className="flex flex-col gap-1 text-sm">
          <li>
            <StatusChip status="ok" size="sm" label={t("matched", { count: r.matched })} />
          </li>
          {r.mismatched.length ? (
            <li>
              <StatusChip
                status="warn"
                size="sm"
                label={t("mismatched", { count: r.mismatched.length })}
              />{" "}
              {r.mismatched.map((m) => m.fullName).join(", ")}
            </li>
          ) : null}
          {r.missing.length ? (
            <li>
              <StatusChip
                status="warn"
                size="sm"
                label={t("missing", { count: r.missing.length })}
              />
            </li>
          ) : null}
          {r.queued ? (
            <li>
              <StatusChip status="idle" size="sm" label={t("queued", { count: r.queued })} />
            </li>
          ) : null}
          {preview.totals.pendingShifts ? (
            <li className="text-status-warn-fg">
              {t("pendingShifts", { count: preview.totals.pendingShifts })}
            </li>
          ) : null}
          {preview.problems.length ? (
            <li className="text-status-danger-fg">
              {t("problems", { count: preview.problems.length })}:{" "}
              {preview.problems.map((p) => p.fullName).join(", ")}
            </li>
          ) : null}
        </ul>
        {!preview.closable ? (
          <p className="text-sm text-muted-foreground">
            {t("closableFrom", { date: preview.closableFrom })}
          </p>
        ) : (
          <>
            <label className="flex items-center gap-2 text-sm font-medium">
              <input
                type="checkbox"
                className="size-5"
                checked={confirm}
                onChange={(e) => setConfirm(e.target.checked)}
              />
              {t("confirm")}
            </label>
            <div>
              <Button icon={Lock} disabled={!confirm} loading={busy} onClick={() => void close()}>
                {t("closeNow")}
              </Button>
            </div>
          </>
        )}
        <FormError message={error} />
      </CardContent>
    </Card>
  );
}

function Questions() {
  const t = useTranslations("payroll");
  const tc = useTranslations("common");
  const format = useFormatter();
  const { can } = useSession();
  const [items, setItems] = useState<Question[] | null>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    api<Question[]>("/v1/pay/questions?open=1")
      .then(setItems)
      .catch((e) => setError(errorText(e, tc("error"), tc("offline"))));
  }, [tc]);
  useEffect(load, [load]);
  const send = async (id: string) => {
    try {
      await api(`/v1/pay/questions/${id}/answer`, {
        method: "POST",
        body: { answer: answers[id] ?? "" },
      });
      load();
    } catch (e) {
      setError(errorText(e, tc("error"), tc("offline")));
    }
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <MessageCircleQuestion className="size-5" aria-hidden />
          {t("questions")}
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {items === null ? <Skeleton className="h-16" /> : null}
        {items?.length === 0 ? <p className="text-muted-foreground">{t("noQuestions")}</p> : null}
        {items?.map((q) => (
          <div key={q.id} className="flex flex-col gap-2 border-b pb-4 last:border-0">
            <p className="text-sm text-muted-foreground">
              {q.fullName}
              {q.badgeNumber ? ` · ${q.badgeNumber}` : ""} · {q.period} ·{" "}
              {format.dateTime(new Date(q.createdAt), { dateStyle: "medium", timeStyle: "short" })}
            </p>
            <p>{q.message}</p>
            {can("pay.write") ? (
              <div className="flex gap-2">
                <Input
                  aria-label={t("answer")}
                  placeholder={t("answerPlaceholder")}
                  value={answers[q.id] ?? ""}
                  onChange={(e) => setAnswers((a) => ({ ...a, [q.id]: e.target.value }))}
                />
                <Button
                  icon={Send}
                  variant="secondary"
                  disabled={!answers[q.id]?.trim()}
                  onClick={() => void send(q.id)}
                >
                  {t("send")}
                </Button>
              </div>
            ) : null}
          </div>
        ))}
        <FormError message={error} />
      </CardContent>
    </Card>
  );
}

/**
 * Money → Pay (spec §11.4): every paid person's month from the running totals (closed months from
 * their payslips), with filters for problems; close the month; download payroll, the payout sheet
 * and payslips; answer guards' questions.
 */
export default function PayPage() {
  const t = useTranslations("payroll");
  const tc = useTranslations("common");
  const { session, can } = useSession();
  const company = session!.company;
  const [period, setPeriod] = useState(() => monthKey(new Date(), company.timezone));
  const [show, setShow] = useState<Show>("all");
  const [q, setQ] = useState("");
  const [data, setData] = useState<PayList | null>(null);
  const [closing, setClosing] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const money = (v: string | null | undefined) => showMoney(v, company.currency, company.locale);

  const load = useCallback(() => {
    const params = new URLSearchParams({ show });
    if (q.trim()) params.set("q", q.trim());
    api<PayList>(`/v1/pay/periods/${period}?${params}`)
      .then((d) => {
        setData(d);
        setError(null);
      })
      .catch((e) => setError(errorText(e, tc("error"), tc("offline"))));
  }, [period, show, q, tc]);
  useEffect(load, [load]);
  // While the worker is still updating people, look again shortly.
  useEffect(() => {
    if (!data?.queued) return;
    const id = setTimeout(load, 5000);
    return () => clearTimeout(id);
  }, [data, load]);

  const download = (kind: "payroll" | "payout", format: "csv" | "xlsx") =>
    downloadFile(
      `/v1/pay/periods/${period}/export?kind=${kind}&format=${format}`,
      `${kind}-${period}.${format}`,
    ).catch((e) => setError(errorText(e, tc("error"), tc("offline"))));

  return (
    <>
      <PageHeader
        title={t("title")}
        description={t("body")}
        action={
          data?.status === "open" && can("pay.write") && !closing ? (
            <Button icon={Lock} variant="secondary" onClick={() => setClosing(true)}>
              {t("closeMonth")}
            </Button>
          ) : null
        }
      />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Button
          variant="ghost"
          size="icon"
          icon={ChevronLeft}
          aria-label={t("prevMonth")}
          onClick={() => {
            setPeriod((p) => shiftMonth(p, -1));
            setClosing(false);
          }}
        />
        <h2 className="min-w-44 text-center text-xl font-semibold" data-testid="pay-month">
          {monthLabel(period, company.locale)}
        </h2>
        <Button
          variant="ghost"
          size="icon"
          icon={ChevronRight}
          aria-label={t("nextMonth")}
          onClick={() => {
            setPeriod((p) => shiftMonth(p, 1));
            setClosing(false);
          }}
        />
        {data ? (
          <StatusChip
            status={data.status === "locked" ? "ok" : "warn"}
            label={data.status === "locked" ? t("locked") : t("open")}
          />
        ) : null}
        {data?.queued ? (
          <StatusChip status="idle" size="sm" label={t("updating", { count: data.queued })} />
        ) : null}
      </div>
      <FormSuccess message={flash} />
      <FormError message={error} />
      {closing && data?.status === "open" ? (
        <div className="mb-6">
          <CloseMonth
            period={period}
            onDone={(n) => {
              setClosing(false);
              setFlash(t("closed", { count: n }));
              load();
            }}
          />
        </div>
      ) : null}

      {data ? (
        <div className="mb-6 grid gap-3 sm:grid-cols-3">
          <Card className="p-5">
            <p className="text-sm text-muted-foreground">{t("totalNet")}</p>
            <p className="text-2xl font-bold tabular-nums">{money(data.totals.netMinor)}</p>
            <p className="text-sm text-muted-foreground">
              {t("staff")}: {data.totals.staff}
            </p>
          </Card>
          <Card className="p-5">
            <p className="text-sm text-muted-foreground">{t("totalGross")}</p>
            <p className="text-2xl font-bold tabular-nums">{money(data.totals.grossMinor)}</p>
          </Card>
          <Card className="p-5">
            <p className="text-sm text-muted-foreground">{t("totalOff")}</p>
            <p className="text-2xl font-bold tabular-nums">{money(data.totals.takenOffMinor)}</p>
          </Card>
        </div>
      ) : null}

      {data?.status === "locked" && can("pay.export") ? (
        <Card className="mb-6 flex flex-wrap items-center gap-2 p-4">
          <span className="mr-2 font-semibold">{t("exports")}</span>
          <Button
            size="sm"
            variant="secondary"
            icon={Download}
            onClick={() => void download("payroll", "csv")}
          >
            {t("payrollCsv")}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            icon={FileSpreadsheet}
            onClick={() => void download("payroll", "xlsx")}
          >
            {t("payrollXlsx")}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            icon={Download}
            onClick={() => void download("payout", "csv")}
          >
            {t("payoutCsv")}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            icon={FileSpreadsheet}
            onClick={() => void download("payout", "xlsx")}
          >
            {t("payoutXlsx")}
          </Button>
        </Card>
      ) : null}

      <div className="mb-3 flex flex-col gap-3 sm:flex-row sm:items-end">
        <div className="flex flex-wrap gap-1" role="tablist">
          {SHOW.map((s) => (
            <button
              key={s}
              role="tab"
              aria-selected={show === s}
              onClick={() => setShow(s)}
              className={cn(
                "h-9 rounded-md px-3 text-sm font-medium",
                show === s ? "bg-primary text-primary-foreground" : "bg-muted hover:bg-muted/70",
              )}
            >
              {t(`show_${s}`)}
            </button>
          ))}
        </div>
        <div className="sm:ml-auto sm:w-72">
          <Field label={t("search")}>
            {({ inputId }) => (
              <div className="relative">
                <Search
                  className="absolute left-3 top-3 size-5 text-muted-foreground"
                  aria-hidden
                />
                <Input
                  id={inputId}
                  className="pl-10"
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                />
              </div>
            )}
          </Field>
        </div>
      </div>

      <Card className="mb-6 overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="border-b text-left text-muted-foreground">
            <tr>
              <th className="p-3 font-medium">{t("colName")}</th>
              <th className="p-3 font-medium">{t("colSite")}</th>
              <th className="p-3 text-right font-medium">{t("colDays")}</th>
              <th className="p-3 text-right font-medium">{t("colAbsent")}</th>
              <th className="p-3 text-right font-medium">{t("colLate")}</th>
              <th className="p-3 text-right font-medium">{t("colNet")}</th>
            </tr>
          </thead>
          <tbody>
            {data === null && !error ? (
              <tr>
                <td colSpan={6} className="p-3">
                  <Skeleton className="h-24" />
                </td>
              </tr>
            ) : null}
            {data?.rows.length === 0 ? (
              <tr>
                <td colSpan={6} className="p-6 text-center text-muted-foreground">
                  {t("empty")}
                </td>
              </tr>
            ) : null}
            {data?.rows.map((r) => (
              <tr
                key={r.userId}
                className="border-b last:border-0 hover:bg-muted/50"
                data-testid="pay-row"
              >
                <td className="p-3">
                  <Link
                    href={`/pay/${r.userId}?period=${period}`}
                    className="font-semibold hover:underline"
                  >
                    {r.fullName}
                  </Link>
                  <span className="block text-xs text-muted-foreground">{r.badgeNumber}</span>
                  <RowChips r={r} />
                </td>
                <td className="p-3">{r.site ?? "—"}</td>
                <td className="p-3 text-right tabular-nums">{r.daysWorked ?? "—"}</td>
                <td className="p-3 text-right tabular-nums">{r.absentDays ?? "—"}</td>
                <td className="p-3 text-right tabular-nums">{r.lateMinutes ?? "—"}</td>
                <td className="p-3 text-right text-base font-semibold tabular-nums">
                  {r.workingOut ? "…" : money(r.netMinor)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>

      <Questions />
    </>
  );
}
