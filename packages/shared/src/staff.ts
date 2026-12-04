/**
 * Staff (guards) — profile, quick-add, salary and bulk import (spec §11.1, §12.2 Staff).
 * DECISIONS D-023: every guard has a badge number (unique in the company; imports match on it).
 * Phone is optional but unique when given.
 */
import { z } from "zod";
import { parseMoney } from "./money";
import { LocalDate } from "./time";

/** Keeps "+" and digits: "+232 76-123 456" → "+23276123456". */
export function normalizePhone(input: string): string {
  const trimmed = input.trim();
  const plus = trimmed.startsWith("+") ? "+" : "";
  return plus + trimmed.replace(/\D/g, "");
}

export const Phone = z
  .string()
  .transform(normalizePhone)
  .pipe(z.string().regex(/^\+?\d{7,15}$/, "Check the phone number"));

/** Badge numbers are compared in capitals, so "a-12" and "A-12" are the same person. */
export const BadgeNumber = z
  .string()
  .trim()
  .toUpperCase()
  .pipe(
    z
      .string()
      .min(1, "Please type a badge number")
      .max(30, "Badge numbers are 30 characters or fewer")
      .regex(/^[A-Z0-9][A-Z0-9\-_/.]*$/, "Use letters, numbers and - _ / . only"),
  );

export const STAFF_LANGUAGES = ["en", "kri", "fr"] as const;
export const StaffLanguage = z.enum(STAFF_LANGUAGES);

const blankToNull = <T extends z.ZodType>(schema: T) =>
  z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? null : v),
    schema.nullable().optional(),
  );

export const StaffInput = z.object({
  fullName: z.string().trim().min(2, "Please type the full name").max(120),
  badgeNumber: BadgeNumber,
  phone: blankToNull(Phone),
  preferredLanguage: StaffLanguage.default("en"),
  /** Main site — also decides which supervisors can see this guard (D-026). */
  homeSiteId: blankToNull(z.uuid()),
  employmentStart: blankToNull(LocalDate),
  employmentEnd: blankToNull(LocalDate),
});
export type StaffInput = z.infer<typeof StaffInput>;

/** A salary as people type it, in the company currency's main unit ("3,000" or "3000.50"). */
export const MoneyText = z.string().trim().min(1, "Please type an amount").max(20);

export const ALLOWANCE_KINDS = ["transport", "food", "risk", "other"] as const;
export const Allowance = z.object({
  kind: z.enum(ALLOWANCE_KINDS),
  label: z.string().trim().max(40).optional(),
  amount: MoneyText,
});

export const SalaryChangeInput = z.object({
  monthlySalary: MoneyText,
  /** Starts from (defaults to the start of the current pay period in the UI). */
  effectiveFrom: LocalDate,
  /** Required when changing an existing salary (§11.1). Checked by the API. */
  reason: z.string().trim().max(300).optional(),
  allowances: z.array(Allowance).max(10).default([]),
});
export type SalaryChangeInput = z.infer<typeof SalaryChangeInput>;

/** Quick-add drawer (§12.2): name, phone, badge, site, shift and salary in one go. */
export const QuickAddInput = StaffInput.extend({
  monthlySalary: blankToNull(MoneyText),
  /** Adds the new guard to this shift pattern, so their shifts appear straight away. */
  rosterTemplateId: blankToNull(z.uuid()),
});
export type QuickAddInput = z.infer<typeof QuickAddInput>;

/** Parses a typed amount into minor units, or explains in plain words why it can't. */
export function parseSalary(
  text: string,
  currency: string,
): { ok: true; minor: bigint } | { ok: false; message: string } {
  const minor = parseMoney(text, currency);
  if (minor === null) return { ok: false, message: "Type the amount as a number, like 3000" };
  if (minor <= 0n) return { ok: false, message: "The salary must be more than 0" };
  if (minor > 99_999_999_999_99n) return { ok: false, message: "This salary is too big" };
  return { ok: true, minor };
}

// ── Bulk import (§12.2: CSV/XLSX, 1,000+ rows, preview, dry run, upsert by badge number) ───────────

/** Columns of the import template, in order. Header matching ignores case, spaces and _ . */
export const IMPORT_COLUMNS = [
  { key: "fullName", header: "Full name", required: true, aliases: ["name", "guard name"] },
  { key: "badgeNumber", header: "Badge number", required: true, aliases: ["badge", "badge id"] },
  { key: "phone", header: "Phone", required: false, aliases: ["phone number", "mobile"] },
  {
    key: "monthlySalary",
    header: "Monthly salary",
    required: false,
    aliases: ["salary", "monthly pay"],
  },
  { key: "salaryFrom", header: "Salary starts from", required: false, aliases: ["salary from"] },
  { key: "homeSite", header: "Site", required: false, aliases: ["home site", "main site"] },
  {
    key: "employmentStart",
    header: "Start date",
    required: false,
    aliases: ["employment start", "joined"],
  },
  { key: "language", header: "Language", required: false, aliases: [] },
] as const;
export type ImportColumnKey = (typeof IMPORT_COLUMNS)[number]["key"];

export const MAX_IMPORT_ROWS = 5000;

const headerKey = (s: string) => s.toLowerCase().replace(/[\s_.-]+/g, "");

/** Maps spreadsheet headers to template columns. Unknown headers are ignored (and reported). */
export function mapImportHeaders(headers: string[]): {
  columns: (ImportColumnKey | null)[];
  missing: string[];
  unknown: string[];
} {
  const lookup = new Map<string, ImportColumnKey>();
  for (const c of IMPORT_COLUMNS) {
    for (const h of [c.header, c.key, ...c.aliases]) lookup.set(headerKey(h), c.key);
  }
  const columns = headers.map((h) => lookup.get(headerKey(h)) ?? null);
  const missing = IMPORT_COLUMNS.filter((c) => c.required && !columns.includes(c.key)).map(
    (c) => c.header,
  );
  const unknown = headers.filter((h, i) => h.trim() !== "" && columns[i] === null);
  return { columns, missing, unknown };
}

/** Accepts 2026-12-31, 31/12/2026 and 31-12-2026 (day first, as written in West Africa and the UK). */
export function parseImportDate(text: string): string | null {
  const t = text.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return LocalDate.safeParse(t).success ? t : null;
  const m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(t);
  if (!m) return null;
  const iso = `${m[3]}-${m[2]!.padStart(2, "0")}-${m[1]!.padStart(2, "0")}`;
  return LocalDate.safeParse(iso).success ? iso : null;
}

export interface ImportRowOk {
  row: number;
  fullName: string;
  badgeNumber: string;
  phone: string | null;
  salaryMinor: string | null;
  salaryFrom: string | null;
  homeSite: string | null;
  employmentStart: string | null;
  language: (typeof STAFF_LANGUAGES)[number];
}
export interface ImportRowError {
  row: number;
  column: string;
  message: string;
}

/** Checks one spreadsheet row. `row` is the 1-based spreadsheet row number shown to people. */
export function parseImportRow(
  row: number,
  values: Partial<Record<ImportColumnKey, string>>,
  currency: string,
): { ok: true; value: ImportRowOk } | { ok: false; errors: ImportRowError[] } {
  const errors: ImportRowError[] = [];
  const get = (k: ImportColumnKey) => (values[k] ?? "").trim();
  const header = (k: ImportColumnKey) => IMPORT_COLUMNS.find((c) => c.key === k)!.header;

  const fullName = get("fullName");
  if (fullName.length < 2 || fullName.length > 120)
    errors.push({ row, column: header("fullName"), message: "Type the full name" });

  const badge = BadgeNumber.safeParse(get("badgeNumber"));
  if (!badge.success)
    errors.push({
      row,
      column: header("badgeNumber"),
      message: badge.error.issues[0]?.message ?? "Check the badge number",
    });

  let phone: string | null = null;
  if (get("phone")) {
    const p = Phone.safeParse(get("phone"));
    if (p.success) phone = p.data;
    else errors.push({ row, column: header("phone"), message: "Check the phone number" });
  }

  let salaryMinor: string | null = null;
  if (get("monthlySalary")) {
    const s = parseSalary(get("monthlySalary"), currency);
    if (s.ok) salaryMinor = s.minor.toString();
    else errors.push({ row, column: header("monthlySalary"), message: s.message });
  }

  const dateField = (k: "salaryFrom" | "employmentStart") => {
    if (!get(k)) return null;
    const d = parseImportDate(get(k));
    if (!d) errors.push({ row, column: header(k), message: "Use a date like 31/12/2026" });
    return d;
  };
  const salaryFrom = dateField("salaryFrom");
  const employmentStart = dateField("employmentStart");

  let language: ImportRowOk["language"] = "en";
  const langText = get("language").toLowerCase();
  if (langText) {
    const byName: Record<string, ImportRowOk["language"]> = {
      en: "en",
      english: "en",
      kri: "kri",
      krio: "kri",
      fr: "fr",
      french: "fr",
      français: "fr",
    };
    const l = byName[langText];
    if (l) language = l;
    else errors.push({ row, column: header("language"), message: "Use English, Krio or French" });
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      row,
      fullName,
      badgeNumber: badge.data!,
      phone,
      salaryMinor,
      salaryFrom,
      homeSite: get("homeSite") || null,
      employmentStart,
      language,
    },
  };
}

/** The CSV template people download (header row + one example). */
export function importTemplateCsv(): string {
  const header = IMPORT_COLUMNS.map((c) => c.header).join(",");
  const example = [
    "Aminata Kamara",
    "G-0001",
    "+23276123456",
    "3000",
    "01/12/2026",
    "Main Gate",
    "01/06/2024",
    "Krio",
  ].join(",");
  return `${header}\n${example}\n`;
}
