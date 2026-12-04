import ExcelJS from "exceljs";

/** A sheet as rows of text cells. Row 0 is the header row. */
export type Sheet = string[][];

/**
 * CSV reader (RFC 4180): quoted fields, "" escapes, CRLF/LF, a UTF-8 BOM, and comma or semicolon
 * separators (Excel in French locales saves with ";").
 */
export function parseCsv(text: string): Sheet {
  const src = text.replace(/^\uFEFF/, "");
  const firstLine = src.slice(0, src.search(/\r?\n|$/));
  const sep =
    (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ";" : ",";
  const rows: Sheet = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
      continue;
    }
    if (c === '"' && field === "") quoted = true;
    else if (c === sep) {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((cell) => cell.trim() !== ""));
}

function cellText(v: ExcelJS.CellValue): string {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === "object") {
    if ("richText" in v) return v.richText.map((r) => r.text).join("");
    if ("text" in v) return String(v.text);
    if ("result" in v) return cellText(v.result as ExcelJS.CellValue);
    if ("error" in v) return "";
    return "";
  }
  return String(v);
}

/** First worksheet of an .xlsx file. */
export async function parseXlsx(buffer: Buffer): Promise<Sheet> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as unknown as ArrayBuffer);
  const ws = wb.worksheets[0];
  if (!ws) return [];
  const rows: Sheet = [];
  ws.eachRow({ includeEmpty: false }, (r) => {
    const values = r.values as ExcelJS.CellValue[]; // 1-based
    const cells: string[] = [];
    for (let i = 1; i < values.length; i++) cells.push(cellText(values[i]));
    rows.push(cells);
  });
  return rows.filter((r) => r.some((cell) => cell.trim() !== ""));
}

export const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export async function readSheet(
  fileName: string,
  contentType: string,
  body: Buffer,
): Promise<Sheet | null> {
  const lower = fileName.toLowerCase();
  // .xlsx files are zip archives: they start with "PK".
  if (
    lower.endsWith(".xlsx") ||
    contentType === XLSX_TYPE ||
    body.subarray(0, 2).toString() === "PK"
  ) {
    try {
      return await parseXlsx(body);
    } catch {
      return null;
    }
  }
  if (lower.endsWith(".xls")) return null; // old Excel format: ask for .xlsx or .csv
  return parseCsv(body.toString("utf8"));
}
