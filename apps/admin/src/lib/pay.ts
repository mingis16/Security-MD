/** Shapes the Pay API returns (money as digit strings in minor units) and small month helpers. */

export interface PayRow {
  userId: string;
  fullName: string;
  badgeNumber: string | null;
  site: string | null;
  payslipId: string | null;
  ok: boolean | null;
  problem: string | null;
  netMinor: string | null;
  grossMinor: string | null;
  takenOffMinor: string | null;
  daysWorked: number | null;
  absentDays: number | null;
  lateMinutes: number | null;
  pendingShifts: number | null;
  capped: boolean | null;
  warn: boolean | null;
  estimate: boolean | null;
  workingOut?: boolean;
}

export interface PayList {
  period: string;
  status: "open" | "locked";
  currency: string;
  closableFrom: string;
  closable: boolean;
  queued: number;
  totals: { staff: number; netMinor: string; grossMinor: string; takenOffMinor: string };
  rows: PayRow[];
}

export interface PayLineView {
  code: string;
  amountMinor: string;
  date: string | null;
  assignmentId: string | null;
  adjustmentId: string | null;
  quantity: number;
  detail: Record<string, string | number>;
  waived: { reason: string; originalMinor: string } | null;
}

export interface GuardMonth {
  period: string;
  status: "open" | "locked";
  currency: string;
  staff: {
    id: string;
    fullName: string;
    badgeNumber: string | null;
    site: string | null;
    payoutMethod: string | null;
    payoutProvider: string | null;
    payoutAccount?: string | null;
  };
  pay: {
    ok: boolean;
    problem?: string;
    payslipId?: string | null;
    baseMinor?: string;
    addedMinor?: string;
    takenOffMinor?: string;
    grossMinor?: string;
    netMinor?: string;
    estimate?: boolean;
    summary?: Record<string, number>;
    dailyWages?: { from: string; to: string; dailyWageMinor: string; divisor: number }[];
    lines: PayLineView[];
  };
  shifts: {
    assignmentId: string;
    status: string;
    extra: boolean;
    lateMinutes: number | null;
    earlyLeaveMinutes: number | null;
    startAt: string;
    endAt: string;
    site: string;
    date: string;
    missedPatrols: number | null;
    waivers: { id: string; rule: string; reason: string }[];
  }[];
  leave: {
    id: string;
    startDate: string;
    endDate: string;
    kind: string;
    paid: boolean;
    reason: string | null;
  }[];
  holidays: { date: string; name: string }[];
  adjustments: {
    id: string;
    kind: string;
    direction: "add" | "deduct";
    totalMinor: string;
    instalments: number;
    startPeriod: string;
    description: string;
    sourcePeriod: string | null;
  }[];
}

const pad = (n: number) => String(n).padStart(2, "0");

export function monthKey(d: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit" })
    .format(d)
    .slice(0, 7);
}

export function shiftMonth(key: string, by: number): string {
  const [y, m] = key.split("-").map(Number) as [number, number];
  const i = y * 12 + (m - 1) + by;
  return `${Math.floor(i / 12)}-${pad((i % 12) + 1)}`;
}

export function monthLabel(key: string, locale: string): string {
  const [y, m] = key.split("-").map(Number) as [number, number];
  return new Intl.DateTimeFormat(locale, {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(y, m - 1, 1)));
}

/** Which way a shift went, for the calendar colour + icon. */
export function shiftTone(status: string): "worked" | "absent" | "leave" | "pending" | "other" {
  if (status === "completed" || status === "late" || status === "on_duty") return "worked";
  if (status === "no_show") return "absent";
  if (status === "on_leave") return "leave";
  if (status === "scheduled" || status === "confirmed") return "pending";
  return "other";
}

/** Rule a deduction line can be waived under. */
export function waivableRule(code: string): string | null {
  return (
    (
      {
        ABSENT: "absent",
        LATE: "late",
        LEFT_EARLY: "left_early",
        MISSED_PATROL: "missed_patrols",
      } as Record<string, string>
    )[code] ?? null
  );
}

export const selectClass =
  "h-11 w-full rounded-md border border-input bg-card px-3 text-base shadow-xs focus-visible:outline-2 focus-visible:outline-ring";
