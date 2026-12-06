"use client";

import {
  ArrowLeft,
  CalendarOff,
  CircleCheck,
  CircleDashed,
  Download,
  HandCoins,
  OctagonAlert,
  Palmtree,
  Plus,
  Save,
  Undo2,
  X,
} from "lucide-react";
import Link from "next/link";
import { useParams, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Suspense, useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/field";
import { FormError, FormSuccess } from "@/components/ui/form-error";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusChip } from "@/components/ui/status-chip";
import { api, downloadFile, errorText } from "@/lib/api";
import { showMoney } from "@/lib/money";
import {
  type GuardMonth,
  monthKey,
  monthLabel,
  type PayLineView,
  selectClass,
  shiftTone,
  waivableRule,
} from "@/lib/pay";
import { useSession } from "@/lib/session";
import { cn } from "@/lib/utils";

const ADJ_KINDS = ["advance", "loan", "uniform", "other_deduction", "bonus", "allowance"] as const;
const LEAVE_KINDS = ["annual", "sick", "family", "unpaid", "other"] as const;
type Loose = (key: string, values?: Record<string, string | number>) => string;

const TONE_STYLE = {
  worked: "bg-status-ok-bg text-status-ok-fg border-status-ok-border",
  absent: "bg-status-danger-bg text-status-danger-fg border-status-danger-border",
  leave: "bg-status-warn-bg text-status-warn-fg border-status-warn-border",
  pending: "bg-status-idle-bg text-status-idle-fg border-status-idle-border",
  other: "bg-muted text-muted-foreground",
} as const;
const TONE_ICON = {
  worked: CircleCheck,
  absent: OctagonAlert,
  leave: Palmtree,
  pending: CircleDashed,
  other: CalendarOff,
} as const;

function Calendar({
  month,
  onWaive,
}: {
  month: GuardMonth;
  onWaive?: (assignmentId: string) => void;
}) {
  const t = useTranslations("payroll") as unknown as Loose;
  const [y, m] = month.period.split("-").map(Number) as [number, number];
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const first = (new Date(Date.UTC(y, m - 1, 1)).getUTCDay() + 6) % 7; // Monday first
  const holidays = new Set(month.holidays.map((h) => h.date));
  const cells: (number | null)[] = [
    ...Array(first).fill(null),
    ...Array.from({ length: days }, (_, i) => i + 1),
  ];
  return (
    <div className="grid grid-cols-7 gap-1" data-testid="pay-calendar">
      {cells.map((d, i) => {
        if (d === null) return <div key={`e${i}`} />;
        const date = `${month.period}-${String(d).padStart(2, "0")}`;
        const shifts = month.shifts.filter((s) => s.date === date);
        return (
          <div
            key={date}
            className={cn(
              "min-h-16 rounded-md border p-1 text-xs",
              holidays.has(date) && "ring-2 ring-primary/40",
            )}
          >
            <span className="font-semibold">{d}</span>
            {shifts.map((s) => {
              const tone = shiftTone(s.status);
              const Icon = TONE_ICON[tone];
              return (
                <button
                  key={s.assignmentId}
                  type="button"
                  onClick={() => onWaive?.(s.assignmentId)}
                  title={`${s.site} · ${t(`status_${tone}`)}${s.lateMinutes ? ` · +${s.lateMinutes} min` : ""}`}
                  className={cn(
                    "mt-0.5 flex w-full items-center gap-1 rounded border px-1 py-0.5 text-left [&_svg]:size-3",
                    TONE_STYLE[tone],
                  )}
                >
                  <Icon aria-hidden />
                  <span className="truncate">
                    {t(`status_${tone}`)}
                    {s.lateMinutes ? ` +${s.lateMinutes}′` : ""}
                    {s.extra ? " ★" : ""}
                  </span>
                </button>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

function lineText(t: Loose, l: PayLineView, currency: string, locale: string): string {
  const d = l.detail ?? {};
  if (l.code === "ADJUSTMENT_ADD" || l.code === "ADJUSTMENT_DEDUCT") {
    const n = Number(d.instalments ?? 1);
    return `${String(d.description ?? t(`kind_${String(d.kind)}`))}${n > 1 ? ` (${d.instalment}/${n})` : ""}`;
  }
  const base = t(`line_${l.code}`);
  if (l.code === "LATE" || l.code === "LEFT_EARLY") return `${base} (${l.quantity} min)`;
  if (l.code === "SALARY") return `${base} (${l.quantity}/${String(d.daysInMonth ?? "")})`;
  if (l.code === "ALLOWANCE") return `${base}: ${String(d.label ?? d.kind ?? "")}`;
  if (d.dailyWageMinor) return `${base} · ${showMoney(String(d.dailyWageMinor), currency, locale)}`;
  return base;
}

function GuardPayInner() {
  const t = useTranslations("payroll") as unknown as Loose;
  const tc = useTranslations("common");
  const { userId } = useParams<{ userId: string }>();
  const params = useSearchParams();
  const { session, can } = useSession();
  const company = session!.company;
  const period = params.get("period") ?? monthKey(new Date(), company.timezone);
  const money = (v: string | null | undefined) => showMoney(v, company.currency, company.locale);
  const [month, setMonth] = useState<GuardMonth | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const [waiveFor, setWaiveFor] = useState<{ assignmentId: string; rule: string } | null>(null);
  const [reason, setReason] = useState("");
  const [adj, setAdj] = useState({ kind: "advance", amount: "", instalments: 1, description: "" });
  const [leave, setLeave] = useState({ startDate: "", endDate: "", kind: "annual", paid: true });
  const [payout, setPayout] = useState({ payoutMethod: "", payoutProvider: "", payoutAccount: "" });
  const fail = useCallback(
    (e: unknown) => setError(errorText(e, tc("error"), tc("offline"))),
    [tc],
  );

  const load = useCallback(() => {
    api<GuardMonth>(`/v1/pay/periods/${period}/staff/${userId}`)
      .then((m) => {
        setMonth(m);
        setPayout({
          payoutMethod: m.staff.payoutMethod ?? "",
          payoutProvider: m.staff.payoutProvider ?? "",
          payoutAccount: m.staff.payoutAccount ?? "",
        });
      })
      .catch(fail);
  }, [period, userId, fail]);
  useEffect(load, [load]);

  const act = async (fn: () => Promise<unknown>, message?: string) => {
    setError(null);
    setFlash(null);
    try {
      await fn();
      if (message) setFlash(message);
      // The worker updates the running totals; this page reads a fresh calculation anyway.
      load();
    } catch (e) {
      fail(e);
    }
  };

  if (!month) return error ? <FormError message={error} /> : <Skeleton className="h-96" />;
  const pay = month.pay;
  const locked = month.status === "locked";
  const writable = can("pay.write");

  return (
    <div className="max-w-5xl">
      <Link
        href="/pay"
        className="mb-4 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4" aria-hidden />
        {t("back")}
      </Link>
      <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold sm:text-3xl">{month.staff.fullName}</h1>
          <p className="text-muted-foreground">
            {[month.staff.badgeNumber, month.staff.site, monthLabel(month.period, company.locale)]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </div>
        {pay.payslipId ? (
          <Button
            variant="secondary"
            icon={Download}
            onClick={() =>
              void downloadFile(
                `/v1/pay/payslips/${pay.payslipId}/pdf`,
                `payslip-${month.period}.pdf`,
              ).catch(fail)
            }
          >
            {t("payslip")}
          </Button>
        ) : null}
      </div>
      <FormSuccess message={flash} />
      <FormError message={error} />

      {pay.ok ? (
        <Card className="mb-6 p-5">
          <p className="text-sm text-muted-foreground">{t("takeHome")}</p>
          <p className="text-4xl font-bold tabular-nums" data-testid="take-home">
            {money(pay.netMinor)}
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            {pay.estimate ? <StatusChip status="idle" size="sm" label={t("estimate")} /> : null}
            {locked ? <StatusChip status="ok" size="sm" label={t("locked")} /> : null}
          </div>
          <dl className="mt-4 grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
            <div>
              <dt className="text-muted-foreground">{t("salary")}</dt>
              <dd className="font-semibold tabular-nums">{money(pay.baseMinor)}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t("added")}</dt>
              <dd className="font-semibold tabular-nums">{money(pay.addedMinor)}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t("gross")}</dt>
              <dd className="font-semibold tabular-nums">{money(pay.grossMinor)}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t("takenOff")}</dt>
              <dd className="font-semibold tabular-nums">{money(pay.takenOffMinor)}</dd>
            </div>
          </dl>
          {pay.dailyWages?.length ? (
            <p className="mt-2 text-sm text-muted-foreground">
              {pay.dailyWages
                .map((d) => t("dailyWage", { amount: money(d.dailyWageMinor) }))
                .join(" · ")}
            </p>
          ) : null}
        </Card>
      ) : (
        <Card className="mb-6 p-5">
          <StatusChip status="danger" label={t("problem")} />
        </Card>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>{t("lines")}</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="flex flex-col divide-y" data-testid="pay-lines">
              {pay.lines.map((l, i) => {
                const rule = waivableRule(l.code);
                return (
                  <li key={i} className="flex items-start justify-between gap-3 py-2">
                    <span>
                      <span className="block">
                        {lineText(t, l, company.currency, company.locale)}
                      </span>
                      <span className="text-xs text-muted-foreground">{l.date ?? ""}</span>
                      {l.waived ? (
                        <span className="block text-xs text-status-ok-fg">
                          {t("waived", { reason: l.waived.reason })}
                        </span>
                      ) : null}
                    </span>
                    <span className="flex items-center gap-2">
                      <span
                        className={cn(
                          "font-semibold tabular-nums",
                          BigInt(l.amountMinor) < 0n && "text-status-danger-fg",
                        )}
                      >
                        {money(l.amountMinor)}
                      </span>
                      {writable && rule && l.assignmentId && !l.waived ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setWaiveFor({ assignmentId: l.assignmentId!, rule })}
                        >
                          {t("waive")}
                        </Button>
                      ) : null}
                      {writable && l.waived && l.assignmentId ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={Undo2}
                          aria-label={t("revoke")}
                          onClick={() => {
                            const w = month.shifts
                              .find((s) => s.assignmentId === l.assignmentId)
                              ?.waivers.find((x) => x.rule === rule);
                            if (w)
                              void act(() =>
                                api(`/v1/pay/waivers/${w.id}/revoke`, { method: "POST", body: {} }),
                              );
                          }}
                        />
                      ) : null}
                    </span>
                  </li>
                );
              })}
            </ul>
            {waiveFor ? (
              <div className="mt-4 flex flex-col gap-2 rounded-md border p-3">
                <p className="font-semibold">
                  {t("waiveTitle")} · {t(`rule_${waiveFor.rule}`)}
                </p>
                <Field label={t("waiveReason")}>
                  {({ inputId }) => (
                    <Input
                      id={inputId}
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                    />
                  )}
                </Field>
                <div className="flex gap-2">
                  <Button
                    disabled={reason.trim().length < 3}
                    onClick={() =>
                      void act(async () => {
                        await api("/v1/pay/waivers", {
                          method: "POST",
                          body: { ...waiveFor, reason },
                        });
                        setWaiveFor(null);
                        setReason("");
                      })
                    }
                  >
                    {t("waive")}
                  </Button>
                  <Button variant="ghost" icon={X} onClick={() => setWaiveFor(null)}>
                    {tc("cancel")}
                  </Button>
                </div>
              </div>
            ) : null}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>{t("calendar")}</CardTitle>
          </CardHeader>
          <CardContent>
            <Calendar month={month} />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <HandCoins className="size-5" aria-hidden />
              {t("adjustments")}
            </CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            {month.adjustments.length === 0 ? (
              <p className="text-muted-foreground">{t("noAdjustments")}</p>
            ) : null}
            <ul className="flex flex-col divide-y">
              {month.adjustments.map((a) => (
                <li key={a.id} className="flex items-center justify-between gap-2 py-2">
                  <span>
                    <span className="block font-medium">{a.description}</span>
                    <span className="text-xs text-muted-foreground">
                      {t(`kind_${a.kind}`)} ·{" "}
                      {t("instalmentsOf", {
                        total: money(a.totalMinor),
                        count: a.instalments,
                        start: a.startPeriod,
                      })}
                    </span>
                  </span>
                  {writable && a.kind !== "correction" ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={X}
                      onClick={() => {
                        const why = window.prompt(t("cancelReason"));
                        if (why && why.trim().length >= 3)
                          void act(() =>
                            api(`/v1/pay/adjustments/${a.id}/cancel`, {
                              method: "POST",
                              body: { reason: why },
                            }),
                          );
                      }}
                    >
                      {t("cancel")}
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
            {writable && !locked ? (
              <form
                className="grid gap-2 sm:grid-cols-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void act(async () => {
                    await api("/v1/pay/adjustments", {
                      method: "POST",
                      body: { userId, ...adj, startPeriod: month.period },
                    });
                    setAdj({ kind: "advance", amount: "", instalments: 1, description: "" });
                  });
                }}
              >
                <Field label={t("kind")}>
                  {({ inputId }) => (
                    <select
                      id={inputId}
                      className={selectClass}
                      value={adj.kind}
                      onChange={(e) => setAdj({ ...adj, kind: e.target.value })}
                    >
                      {ADJ_KINDS.map((k) => (
                        <option key={k} value={k}>
                          {t(`kind_${k}`)}
                        </option>
                      ))}
                    </select>
                  )}
                </Field>
                <Field label={t("amount", { currency: company.currency })}>
                  {({ inputId }) => (
                    <Input
                      id={inputId}
                      inputMode="decimal"
                      value={adj.amount}
                      onChange={(e) => setAdj({ ...adj, amount: e.target.value })}
                    />
                  )}
                </Field>
                <Field label={t("instalments")}>
                  {({ inputId }) => (
                    <Input
                      id={inputId}
                      type="number"
                      min={1}
                      max={24}
                      value={adj.instalments}
                      onChange={(e) => setAdj({ ...adj, instalments: Number(e.target.value) || 1 })}
                    />
                  )}
                </Field>
                <Field label={t("description")}>
                  {({ inputId }) => (
                    <Input
                      id={inputId}
                      value={adj.description}
                      onChange={(e) => setAdj({ ...adj, description: e.target.value })}
                    />
                  )}
                </Field>
                <div className="sm:col-span-2">
                  <Button
                    type="submit"
                    icon={Plus}
                    disabled={!adj.amount || !adj.description.trim()}
                  >
                    {t("addAdjustment")}
                  </Button>
                </div>
              </form>
            ) : null}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Palmtree className="size-5" aria-hidden />
              {t("leave")}
            </CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            {month.leave.length === 0 ? (
              <p className="text-muted-foreground">{t("noLeave")}</p>
            ) : null}
            <ul className="flex flex-col divide-y">
              {month.leave.map((l) => (
                <li key={l.id} className="flex items-center justify-between gap-2 py-2">
                  <span>
                    <span className="block font-medium">{t(`leave_${l.kind}`)}</span>
                    <span className="text-xs text-muted-foreground">
                      {l.startDate} → {l.endDate} · {l.paid ? t("paid") : t("leave_unpaid")}
                    </span>
                  </span>
                  {can("schedule.write") ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={X}
                      onClick={() =>
                        void act(() => api(`/v1/pay/leave/${l.id}`, { method: "DELETE" }))
                      }
                    >
                      {t("cancelLeave")}
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
            {can("schedule.write") ? (
              <form
                className="grid gap-2 sm:grid-cols-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void (async () => {
                    setError(null);
                    try {
                      const r = await api<{ shiftsOnLeave: number }>("/v1/pay/leave", {
                        method: "POST",
                        body: { userId, ...leave },
                      });
                      setFlash(t("leaveSaved", { count: r.shiftsOnLeave }));
                      load();
                    } catch (err) {
                      fail(err);
                    }
                  })();
                }}
              >
                <Field label={t("from")}>
                  {({ inputId }) => (
                    <Input
                      id={inputId}
                      type="date"
                      value={leave.startDate}
                      onChange={(e) => setLeave({ ...leave, startDate: e.target.value })}
                    />
                  )}
                </Field>
                <Field label={t("to")}>
                  {({ inputId }) => (
                    <Input
                      id={inputId}
                      type="date"
                      value={leave.endDate}
                      onChange={(e) => setLeave({ ...leave, endDate: e.target.value })}
                    />
                  )}
                </Field>
                <Field label={t("kind")}>
                  {({ inputId }) => (
                    <select
                      id={inputId}
                      className={selectClass}
                      value={leave.kind}
                      onChange={(e) => setLeave({ ...leave, kind: e.target.value })}
                    >
                      {LEAVE_KINDS.map((k) => (
                        <option key={k} value={k}>
                          {t(`leave_${k}`)}
                        </option>
                      ))}
                    </select>
                  )}
                </Field>
                <label className="flex items-center gap-2 self-end pb-3 text-sm font-medium">
                  <input
                    type="checkbox"
                    className="size-5"
                    checked={leave.kind !== "unpaid" && leave.paid}
                    disabled={leave.kind === "unpaid"}
                    onChange={(e) => setLeave({ ...leave, paid: e.target.checked })}
                  />
                  {t("paid")}
                </label>
                <div className="sm:col-span-2">
                  <Button type="submit" icon={Plus} disabled={!leave.startDate || !leave.endDate}>
                    {t("addLeave")}
                  </Button>
                </div>
              </form>
            ) : null}
          </CardContent>
        </Card>

        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>{t("payout")}</CardTitle>
          </CardHeader>
          <CardContent>
            <form
              className="grid gap-2 sm:grid-cols-3"
              onSubmit={(e) => {
                e.preventDefault();
                void act(
                  () =>
                    api(`/v1/pay/staff/${userId}/payout`, {
                      method: "PUT",
                      body: {
                        payoutMethod: payout.payoutMethod || null,
                        payoutProvider: payout.payoutProvider || null,
                        payoutAccount: payout.payoutAccount || null,
                      },
                    }),
                  t("saved"),
                );
              }}
            >
              <Field label={t("payoutMethod")}>
                {({ inputId }) => (
                  <select
                    id={inputId}
                    className={selectClass}
                    value={payout.payoutMethod}
                    disabled={!writable}
                    onChange={(e) => setPayout({ ...payout, payoutMethod: e.target.value })}
                  >
                    <option value="">—</option>
                    {["mobile_money", "bank", "cash"].map((m) => (
                      <option key={m} value={m}>
                        {t(`method_${m}`)}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
              <Field label={t("payoutProvider")}>
                {({ inputId }) => (
                  <Input
                    id={inputId}
                    value={payout.payoutProvider}
                    disabled={!writable}
                    onChange={(e) => setPayout({ ...payout, payoutProvider: e.target.value })}
                  />
                )}
              </Field>
              <Field label={t("payoutAccount")}>
                {({ inputId }) => (
                  <Input
                    id={inputId}
                    value={payout.payoutAccount}
                    disabled={!writable}
                    onChange={(e) => setPayout({ ...payout, payoutAccount: e.target.value })}
                  />
                )}
              </Field>
              {writable ? (
                <div className="sm:col-span-3">
                  <Button type="submit" variant="secondary" icon={Save}>
                    {t("save")}
                  </Button>
                </div>
              ) : null}
            </form>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

/** One person's month: the numbers, every line ("why"), a calendar, and what the office can change. */
export default function GuardPayPage() {
  return (
    <Suspense fallback={<Skeleton className="h-96" />}>
      <GuardPayInner />
    </Suspense>
  );
}
