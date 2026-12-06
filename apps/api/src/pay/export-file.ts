import { currencyExponent } from "@guardops/shared";
import ExcelJS from "exceljs";
import { XLSX_TYPE } from "../staff/spreadsheet.js";

export type Cell = string | number | null;
export interface ExportFile {
  filename: string;
  contentType: string;
  body: Buffer;
}
export type ExportFormat = "csv" | "xlsx";

/** Text that a spreadsheet would run as a formula gets a leading quote (CSV injection). */
function safeText(v: string): string {
  return /^[=+@\t\r]/.test(v) || (/^-/.test(v) && !/^-\d+(\.\d+)?$/.test(v)) ? `'${v}` : v;
}

function csvCell(v: Cell): string {
  if (v === null) return "";
  const s = typeof v === "number" ? String(v) : safeText(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Minor units → "2897.92" (exact; no floats). */
export function majorText(minor: bigint | string, currency: string): string {
  const v = BigInt(minor);
  const exp = currencyExponent(currency);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  if (exp === 0) return `${neg ? "-" : ""}${abs}`;
  const d = 10n ** BigInt(exp);
  return `${neg ? "-" : ""}${abs / d}.${(abs % d).toString().padStart(exp, "0")}`;
}

export async function buildExport(
  name: string,
  format: ExportFormat,
  header: string[],
  rows: Cell[][],
): Promise<ExportFile> {
  if (format === "csv") {
    const text = [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n");
    // BOM so Excel opens UTF-8 names correctly.
    return {
      filename: `${name}.csv`,
      contentType: "text/csv; charset=utf-8",
      body: Buffer.from(`\uFEFF${text}\r\n`, "utf8"),
    };
  }
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(name.slice(0, 31));
  ws.addRow(header).font = { bold: true };
  for (const r of rows) ws.addRow(r.map((v) => (typeof v === "string" ? safeText(v) : v)));
  ws.columns.forEach((c) => {
    c.width = 18;
  });
  return {
    filename: `${name}.xlsx`,
    contentType: XLSX_TYPE,
    body: Buffer.from(await wb.xlsx.writeBuffer()),
  };
}
