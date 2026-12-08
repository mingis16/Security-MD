import { currencyExponent, type EffectivePlan, type UiStatus } from "@guardops/shared";

/** Shapes the billing endpoints return (Phase 9). Money is integer minor units sent as text. */
export type InvoiceStatus = "draft" | "issued" | "paid" | "void";

export interface InvoiceLine {
  kind: "guards" | "manual";
  description: string;
  quantityHundredths?: number;
  unitMinor?: string | null;
  amountMinor: string;
}

export interface Invoice {
  id: string;
  tenantId: string;
  number: string | null;
  period: string;
  year: number;
  month: number;
  status: InvoiceStatus;
  currency: string;
  planCode: string;
  lines: InvoiceLine[];
  totalMinor: string;
  paidMinor: string;
  activeGuardDays: number;
  problem: string | null;
  problemText: string | null;
  issuedAt: string | null;
  dueAt: string | null;
  paidAt: string | null;
  voidedAt: string | null;
  voidReason: string | null;
  companyName?: string;
}

export interface Payment {
  id: string;
  invoiceId: string;
  amountMinor: string;
  method: string;
  reference: string;
  paidOn: string;
  note: string | null;
  createdAt: string;
}

export interface UsageDay {
  date: string;
  activeGuards: number;
  guardAccounts: number;
  sites: number;
  storageBytes: number | null;
  messages: number;
  status: string;
  planCode: string;
  billable: boolean;
}

export interface MonthUsage {
  days: UsageDay[];
  billableGuardDays: number;
  daysInMonth: number;
  averageHundredths: number;
}

export interface Plan {
  code: string;
  name: string;
  description: string;
  isTrial: boolean;
  prices: Record<string, string>;
  features: EffectivePlan["features"];
  limits: EffectivePlan["limits"];
  archivedAt: string | null;
  companies?: number;
}

export const INVOICE_UI: Record<InvoiceStatus, UiStatus> = {
  draft: "idle",
  issued: "warn",
  paid: "ok",
  void: "idle",
};

/** Minor units → plain decimal text for an input box ("5000" SLE → "50.00"). */
export function minorToDecimal(minor: string | bigint, currency: string): string {
  const exp = currencyExponent(currency);
  const v = typeof minor === "bigint" ? minor : BigInt(minor);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const d = 10n ** BigInt(exp);
  const frac = exp > 0 ? `.${(abs % d).toString().padStart(exp, "0")}` : "";
  return `${neg ? "-" : ""}${(abs / d).toString()}${frac}`;
}

/** Average guards a day: hundredths → "12.34". */
export const hundredths = (h: number) => (h / 100).toFixed(2);

export function bytesText(b: number | null): string {
  if (b === null) return "—";
  if (b < 1024 ** 2) return `${Math.round(b / 1024)} KB`;
  if (b < 1024 ** 3) return `${(b / 1024 ** 2).toFixed(1)} MB`;
  return `${(b / 1024 ** 3).toFixed(2)} GB`;
}

/** "2026-11" → previous month of today in UTC, as { year, month }. */
export function previousMonth(now = new Date()): { year: number; month: number } {
  const m = now.getUTCMonth(); // 0-based: this is already "last month" 1-based
  return m === 0
    ? { year: now.getUTCFullYear() - 1, month: 12 }
    : { year: now.getUTCFullYear(), month: m };
}
