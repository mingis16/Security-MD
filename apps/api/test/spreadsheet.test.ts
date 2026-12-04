import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { parseCsv, parseXlsx, readSheet, XLSX_TYPE } from "../src/staff/spreadsheet.js";

describe("parseCsv", () => {
  it("reads quoted fields, escaped quotes and CRLF", () => {
    const rows = parseCsv(
      'Full name,Badge number\r\n"Kamara, Ibrahim",G-1\r\n"Say ""hi""",G-2\r\n',
    );
    expect(rows).toEqual([
      ["Full name", "Badge number"],
      ["Kamara, Ibrahim", "G-1"],
      ['Say "hi"', "G-2"],
    ]);
  });

  it("strips a UTF-8 BOM and skips blank lines", () => {
    const rows = parseCsv("﻿Full name,Badge number\n\nAminata,G-9\n,\n");
    expect(rows).toEqual([
      ["Full name", "Badge number"],
      ["Aminata", "G-9"],
    ]);
  });

  it("detects semicolon separators (French Excel)", () => {
    expect(parseCsv("Full name;Monthly salary\nJean;1 500,50\n")).toEqual([
      ["Full name", "Monthly salary"],
      ["Jean", "1 500,50"],
    ]);
  });

  it("keeps line breaks inside quoted fields", () => {
    expect(parseCsv('a,b\n"line1\nline2",x')).toEqual([
      ["a", "b"],
      ["line1\nline2", "x"],
    ]);
  });

  it("handles a last line without a newline", () => {
    expect(parseCsv("a,b\n1,2")).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
  });
});

describe("parseXlsx", () => {
  it("reads the first sheet, dates as ISO and formulas as their result", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Staff");
    ws.addRow(["Full name", "Badge number", "Start date", "Monthly salary"]);
    ws.addRow([
      "Fatmata",
      "G-10",
      new Date(Date.UTC(2026, 10, 3)),
      { formula: "1000+500", result: 1500 },
    ]);
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    const rows = await parseXlsx(buf);
    expect(rows).toEqual([
      ["Full name", "Badge number", "Start date", "Monthly salary"],
      ["Fatmata", "G-10", "2026-11-03", "1500"],
    ]);
    expect(await readSheet("staff.xlsx", XLSX_TYPE, buf)).toEqual(rows);
  });
});
