import { formatMoney, money } from "@guardops/shared";
import type { TFunction } from "i18next";

/** What `GET /v1/me/pay` returns (money as digit strings in minor units). */
export interface MyPayLine {
  code: string;
  amountMinor: string;
  date: string | null;
  quantity: number;
  detail: Record<string, string | number>;
  waived: { reason: string; originalMinor: string } | null;
}
export interface MyPay {
  period: string;
  status: "open" | "locked";
  currency: string;
  pay: {
    ok: boolean;
    problem?: string;
    payslipId?: string | null;
    baseMinor?: string;
    addedMinor?: string;
    takenOffMinor?: string;
    netMinor?: string;
    estimate?: boolean;
    summary?: {
      daysWorked: number;
      absentDays: number;
      leaveDays: number;
      lateMinutes: number;
      missedPatrols: number;
      extraShifts: number;
      pendingShifts: number;
    };
    lines: MyPayLine[];
  };
  payslips: { id: string; period: string; netMinor: string; currency: string }[];
  questions: {
    id: string;
    period: string;
    message: string;
    createdAt: string;
    answeredAt: string | null;
    answer: string | null;
  }[];
}

const pad = (n: number) => String(n).padStart(2, "0");

export function monthKeyIn(d: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit" })
      .format(d)
      .slice(0, 7);
  } catch {
    return d.toISOString().slice(0, 7);
  }
}

export function addMonths(key: string, by: number): string {
  const [y, m] = key.split("-").map(Number) as [number, number];
  const i = y * 12 + (m - 1) + by;
  return `${Math.floor(i / 12)}-${pad((i % 12) + 1)}`;
}

export function monthName(key: string, locale: string): string {
  const [y, m] = key.split("-").map(Number) as [number, number];
  try {
    return new Intl.DateTimeFormat(locale, {
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    }).format(new Date(Date.UTC(y, m - 1, 1)));
  } catch {
    return key;
  }
}

/** "SLE 2,897.92" — never a float: the amount stays a bigint all the way. */
export function moneyText(minor: string | undefined | null, currency: string, locale: string) {
  if (minor === undefined || minor === null || minor === "") return "—";
  try {
    return formatMoney(money(BigInt(minor), currency), locale);
  } catch {
    return "—";
  }
}

/** One line of "how it was worked out", in plain words. */
export function lineText(t: TFunction, l: MyPayLine): string {
  const d = l.detail;
  switch (l.code) {
    case "ABSENT":
    case "LEAVE_UNPAID":
    case "EXTRA_SHIFT":
    case "HOLIDAY":
      return t(`myPay.line.${l.code}`, { count: l.quantity || 1 });
    case "LATE":
    case "LEFT_EARLY":
      return t(`myPay.line.${l.code}`, { minutes: l.quantity });
    case "MISSED_PATROL":
      return t("myPay.line.MISSED_PATROL", { count: l.quantity });
    case "ADJUSTMENT_ADD":
    case "ADJUSTMENT_DEDUCT": {
      const what = String(d.description ?? "") || t(`myPay.kind.${String(d.kind ?? "other")}`);
      return Number(d.instalments) > 1
        ? t("myPay.line.instalment", { what, n: d.instalment, of: d.instalments })
        : what;
    }
    case "CAP":
      return t("myPay.line.CAP", { percent: d.maxDeductionPercent ?? l.quantity });
    default:
      return t(`myPay.line.${l.code}`, { defaultValue: l.code });
  }
}

/** What 🔊 says: the take-home first, then the three numbers, then the days. */
export function payWords(t: TFunction, p: MyPay, locale: string): string {
  const month = monthName(p.period, locale);
  if (!p.pay.ok) return [t("myPay.title"), month, t("myPay.noSalary")].join(". ");
  const m = (v?: string) => moneyText(v, p.currency, locale);
  const s = p.pay.summary;
  const parts = [
    t(p.pay.estimate ? "myPay.sayEstimate" : "myPay.sayFinal", {
      month,
      amount: m(p.pay.netMinor),
    }),
    t("myPay.saySalary", { amount: m(p.pay.baseMinor) }),
    t("myPay.sayAdded", { amount: m(p.pay.addedMinor) }),
    t("myPay.sayTakenOff", { amount: m(p.pay.takenOffMinor) }),
  ];
  if (s) {
    parts.push(t("myPay.sayDays", { count: s.daysWorked }));
    if (s.absentDays) parts.push(t("myPay.sayAbsent", { count: s.absentDays }));
    if (s.lateMinutes) parts.push(t("myPay.sayLate", { minutes: s.lateMinutes }));
  }
  return parts.join(". ");
}
