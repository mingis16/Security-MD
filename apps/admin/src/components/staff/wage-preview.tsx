"use client";

import { parseSalary, payroll, type TenantSettings } from "@guardops/shared";
import { useTranslations } from "next-intl";
import { showMoney } from "@/lib/money";

/**
 * Live daily-wage preview under a salary box (spec §11.1): "Daily wage this month: SLE 115.38
 * (3,000 ÷ 26 days)". Exact integer maths from the shared payroll module — the same code payroll uses.
 */
export function dailyWagePreview(
  salaryText: string,
  pay: TenantSettings["pay"],
  currency: string,
  today: Date,
  scheduledWorkDays?: number,
):
  | { ok: true; daily: bigint; divisor: number; estimate: boolean; salary: bigint }
  | { ok: false; message: string }
  | null {
  if (!salaryText.trim()) return null;
  const s = parseSalary(salaryText, currency);
  if (!s.ok) return { ok: false, message: s.message };
  const w = payroll.dailyWage({
    monthlySalaryMinor: s.minor,
    method: pay.dailyRateMethod,
    fixedDays: pay.fixedDays,
    year: today.getFullYear(),
    month: today.getMonth() + 1,
    // Before any shifts exist, a "scheduled shifts" company sees an estimate on 26 days.
    scheduledWorkDays: scheduledWorkDays && scheduledWorkDays > 0 ? scheduledWorkDays : 26,
  });
  if (!w.ok) return null;
  return {
    ok: true,
    daily: w.amountMinor,
    divisor: w.divisor,
    estimate: w.estimate,
    salary: s.minor,
  };
}

export function WagePreview({
  salaryText,
  pay,
  currency,
  locale,
  scheduledWorkDays,
}: {
  salaryText: string;
  pay: TenantSettings["pay"];
  currency: string;
  locale: string;
  scheduledWorkDays?: number;
}) {
  const t = useTranslations("pay");
  const r = dailyWagePreview(salaryText, pay, currency, new Date(), scheduledWorkDays);
  if (!r) return null;
  if (!r.ok) return <p className="text-sm font-medium text-status-danger-fg">{r.message}</p>;
  return (
    <p className="rounded-md bg-muted px-3 py-2 text-sm" aria-live="polite">
      <span className="font-semibold">
        {t("dailyThisMonth", { amount: showMoney(r.daily, currency, locale) })}
      </span>{" "}
      <span className="text-muted-foreground">
        {t(r.estimate ? "divisorEstimate" : "divisor", {
          salary: showMoney(r.salary, currency, locale),
          days: r.divisor,
        })}
      </span>
    </p>
  );
}
