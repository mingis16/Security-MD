/**
 * PDFs made on the server (spec §11.5, §12.3): payslips and the daily client report. pdfkit with its
 * built-in Helvetica, so no font files ship with the app — which also means Latin text only: PDFs
 * are in English for now (D-094). Money is formatted from bigint minor units, never floats.
 */
import { formatMoney, money } from "@guardops/shared";
import PDFDocument from "pdfkit";
import type { StoredPayLine } from "./schema";

const INK = "#111827";
const MUTED = "#6b7280";
const LINE = "#e5e7eb";
const RED = "#b91c1c";

/** Helvetica (WinAnsi) has no narrow no-break space; Intl uses it in some locales. */
const plain = (s: string) => s.replace(/\s/g, " ");
export const moneyText = (minor: bigint | string, currency: string) =>
  plain(formatMoney(money(BigInt(minor), currency), "en"));

function render(build: (doc: PDFKit.PDFDocument) => void): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 48, info: { Producer: "GuardOps" } });
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    try {
      build(doc);
      doc.end();
    } catch (err) {
      reject(err as Error);
    }
  });
}

function rule(doc: PDFKit.PDFDocument) {
  const y = doc.y + 4;
  doc
    .moveTo(doc.page.margins.left, y)
    .lineTo(doc.page.width - doc.page.margins.right, y)
    .strokeColor(LINE)
    .lineWidth(1)
    .stroke();
  doc.y = y + 8;
}

/** A row of columns at fixed x positions (fractions of the width). */
function row(
  doc: PDFKit.PDFDocument,
  cells: { text: string; at: number; width: number; align?: "left" | "right"; color?: string }[],
  opts: { bold?: boolean; size?: number } = {},
) {
  const left = doc.page.margins.left;
  const width = doc.page.width - left - doc.page.margins.right;
  if (doc.y > doc.page.height - doc.page.margins.bottom - 30) doc.addPage();
  const y = doc.y;
  let maxH = 0;
  doc.font(opts.bold ? "Helvetica-Bold" : "Helvetica").fontSize(opts.size ?? 10);
  for (const c of cells) {
    const w = c.width * width;
    const h = doc.heightOfString(c.text, { width: w });
    maxH = Math.max(maxH, h);
    doc.fillColor(c.color ?? INK).text(c.text, left + c.at * width, y, {
      width: w,
      align: c.align ?? "left",
    });
  }
  doc.x = left;
  doc.y = y + maxH + 4;
}

// ── payslip ───────────────────────────────────────────────────────────────────────────────────────

export interface PayslipPdfInput {
  company: { name: string };
  period: string;
  currency: string;
  staff: {
    fullName: string;
    badgeNumber: string | null;
    site: string | null;
    payoutMethod: string | null;
    payoutProvider: string | null;
    payoutAccount: string | null;
  };
  baseMinor: string;
  addedMinor: string;
  takenOffMinor: string;
  grossMinor: string;
  netMinor: string;
  summary: {
    daysWorked: number;
    absentDays: number;
    leaveDays: number;
    lateMinutes: number;
    extraShifts: number;
    missedPatrols: number;
  };
  dailyWages: { from: string; to: string; dailyWageMinor: string; divisor: number }[];
  lines: StoredPayLine[];
  /** e.g. "Closed on 1 Dec 2026". */
  note?: string;
}

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
export const monthName = (period: string) =>
  `${MONTHS[Number(period.slice(5, 7)) - 1] ?? ""} ${period.slice(0, 4)}`;

/** Plain-English name for a pay line (payslip PDF, exports). */
export function payLineLabel(l: Pick<StoredPayLine, "code" | "detail" | "quantity">): string {
  const d = l.detail ?? {};
  switch (l.code) {
    case "SALARY":
      return `Salary (${l.quantity} of ${String(d.daysInMonth ?? "")} days)`;
    case "ALLOWANCE":
      return `Allowance: ${String(d.label ?? d.kind ?? "")}`;
    case "ABSENT":
      return "Absent";
    case "LEAVE_UNPAID":
      return "Unpaid leave";
    case "LATE":
      return `Late (${String(d.minutes ?? l.quantity)} min)`;
    case "LEFT_EARLY":
      return `Left early (${String(d.minutes ?? l.quantity)} min)`;
    case "MISSED_PATROL":
      return `Missed patrols (${l.quantity})`;
    case "EXTRA_SHIFT":
      return "Extra shift";
    case "HOLIDAY":
      return "Public holiday extra";
    case "ADJUSTMENT_ADD":
    case "ADJUSTMENT_DEDUCT": {
      const n = Number(d.instalments ?? 1);
      const part = n > 1 ? ` (${String(d.instalment)} of ${n})` : "";
      return `${String(d.description ?? d.kind ?? "Adjustment")}${part}`;
    }
    case "CAP":
      return `Limit: at most ${String(d.maxDeductionPercent ?? l.quantity)}% taken off`;
    default:
      return l.code;
  }
}

const shortDate = (iso: string | null) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}` : "");

export function payslipPdf(p: PayslipPdfInput): Promise<Buffer> {
  return render((doc) => {
    const m = (v: bigint | string) => moneyText(v, p.currency);
    doc.font("Helvetica-Bold").fontSize(18).fillColor(INK).text(p.company.name);
    doc
      .font("Helvetica")
      .fontSize(12)
      .fillColor(MUTED)
      .text(`Payslip — ${monthName(p.period)}`);
    doc.moveDown(0.6);
    row(
      doc,
      [
        { text: p.staff.fullName, at: 0, width: 0.6 },
        {
          text: p.staff.badgeNumber ? `Badge ${p.staff.badgeNumber}` : "",
          at: 0.6,
          width: 0.4,
          align: "right",
        },
      ],
      { bold: true, size: 12 },
    );
    const payout = [p.staff.payoutProvider ?? p.staff.payoutMethod, p.staff.payoutAccount]
      .filter(Boolean)
      .join(" · ");
    row(doc, [
      { text: p.staff.site ?? "", at: 0, width: 0.5, color: MUTED },
      {
        text: payout ? `Paid to: ${payout}` : "",
        at: 0.5,
        width: 0.5,
        align: "right",
        color: MUTED,
      },
    ]);
    rule(doc);

    // The big number first.
    doc.font("Helvetica").fontSize(11).fillColor(MUTED).text("Take-home pay");
    doc.font("Helvetica-Bold").fontSize(26).fillColor(INK).text(m(p.netMinor));
    doc.moveDown(0.4);
    const s = p.summary;
    doc
      .font("Helvetica")
      .fontSize(10)
      .fillColor(MUTED)
      .text(
        `Days worked ${s.daysWorked} · Absent ${s.absentDays} · Leave ${s.leaveDays} · Late ${s.lateMinutes} min · Extra shifts ${s.extraShifts} · Missed patrols ${s.missedPatrols}`,
      );
    rule(doc);

    row(
      doc,
      [
        { text: "Date", at: 0, width: 0.12 },
        { text: "Item", at: 0.12, width: 0.6 },
        { text: "Amount", at: 0.72, width: 0.28, align: "right" },
      ],
      { bold: true },
    );
    for (const l of p.lines) {
      const amount = BigInt(l.amountMinor);
      const label = payLineLabel(l) + (l.waived ? ` — waived: ${l.waived.reason}` : "");
      row(doc, [
        { text: shortDate(l.date), at: 0, width: 0.12, color: MUTED },
        { text: label, at: 0.12, width: 0.6 },
        {
          text: l.waived ? `${m(0n)} (was ${m(l.waived.originalMinor)})` : m(amount),
          at: 0.72,
          width: 0.28,
          align: "right",
          color: amount < 0n ? RED : INK,
        },
      ]);
    }
    rule(doc);
    const total = (label: string, v: string, bold = false) =>
      row(
        doc,
        [
          { text: label, at: 0.4, width: 0.32 },
          { text: m(v), at: 0.72, width: 0.28, align: "right" },
        ],
        { bold },
      );
    total("Salary", p.baseMinor);
    total("Added", p.addedMinor);
    total("Gross", p.grossMinor);
    total("Taken off", (-BigInt(p.takenOffMinor)).toString());
    total("Take-home pay", p.netMinor, true);
    rule(doc);
    const dw = p.dailyWages
      .map(
        (d) =>
          `${m(d.dailyWageMinor)} a day (${shortDate(d.from)}–${shortDate(d.to)}, salary ÷ ${d.divisor})`,
      )
      .join("; ");
    doc
      .font("Helvetica")
      .fontSize(9)
      .fillColor(MUTED)
      .text(`Daily wage: ${dw || "—"}`);
    if (p.note) doc.text(p.note);
    doc.text("Questions? Use “Ask about my pay” in the app or speak to the office.");
  });
}

// ── daily client report ───────────────────────────────────────────────────────────────────────────

export interface DailyReportPdfInput {
  company: { name: string };
  client: { name: string };
  /** The day covered, YYYY-MM-DD (company time). */
  date: string;
  sites: {
    name: string;
    shifts: {
      guard: string;
      planned: string;
      status: string;
      clockIn: string | null;
      clockOut: string | null;
      lateMinutes: number;
      patrols: string | null;
    }[];
    issues: { time: string; text: string }[];
  }[];
}

export function dailyReportPdf(r: DailyReportPdfInput): Promise<Buffer> {
  return render((doc) => {
    doc.font("Helvetica-Bold").fontSize(18).fillColor(INK).text(r.client.name);
    doc
      .font("Helvetica")
      .fontSize(12)
      .fillColor(MUTED)
      .text(`Daily security report — ${r.date} · from ${r.company.name}`);
    doc.moveDown(0.6);
    if (!r.sites.length)
      doc.fillColor(INK).text("No shifts were booked at your sites on this day.");
    for (const site of r.sites) {
      doc.moveDown(0.4);
      doc.font("Helvetica-Bold").fontSize(13).fillColor(INK).text(site.name);
      rule(doc);
      row(
        doc,
        [
          { text: "Guard", at: 0, width: 0.26 },
          { text: "Planned", at: 0.26, width: 0.18 },
          { text: "In / out", at: 0.44, width: 0.18 },
          { text: "Status", at: 0.62, width: 0.22 },
          { text: "Patrols", at: 0.84, width: 0.16, align: "right" },
        ],
        { bold: true, size: 9 },
      );
      if (!site.shifts.length)
        row(doc, [{ text: "No shifts", at: 0, width: 1, color: MUTED }], { size: 9 });
      for (const s of site.shifts) {
        const status = s.lateMinutes > 0 ? `${s.status} (late ${s.lateMinutes} min)` : s.status;
        row(
          doc,
          [
            { text: s.guard, at: 0, width: 0.26 },
            { text: s.planned, at: 0.26, width: 0.18, color: MUTED },
            { text: `${s.clockIn ?? "—"} / ${s.clockOut ?? "—"}`, at: 0.44, width: 0.18 },
            {
              text: status,
              at: 0.62,
              width: 0.22,
              color: /absent|no.show/i.test(s.status) ? RED : INK,
            },
            { text: s.patrols ?? "—", at: 0.84, width: 0.16, align: "right" },
          ],
          { size: 9 },
        );
      }
      if (site.issues.length) {
        doc.moveDown(0.3);
        doc.font("Helvetica-Bold").fontSize(10).fillColor(INK).text("Issues");
        for (const i of site.issues)
          row(
            doc,
            [
              { text: i.time, at: 0, width: 0.12, color: MUTED },
              { text: i.text, at: 0.12, width: 0.88 },
            ],
            { size: 9 },
          );
      }
    }
    doc.moveDown(1);
    doc
      .font("Helvetica")
      .fontSize(8)
      .fillColor(MUTED)
      .text("Times are local to the sites. To stop these emails, ask your security company.");
  });
}

// ── invoice (Phase 9) ─────────────────────────────────────────────────────────────────────────────

export interface InvoicePdfInput {
  /** Who sends the invoice (Platform settings → billing details). */
  from: { name: string; address: string };
  company: { name: string };
  number: string | null;
  status: "draft" | "issued" | "paid" | "void";
  /** "2026-11" — the month the invoice is for. */
  period: string;
  currency: string;
  issuedAt: Date | null;
  dueAt: Date | null;
  lines: { description: string; amountMinor: string }[];
  totalMinor: string;
  paidMinor: string;
  paymentInstructions: string;
  footer: string;
}

const dayText = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : "—");

export function invoicePdf(p: InvoicePdfInput): Promise<Buffer> {
  return render((doc) => {
    const m = (v: bigint | string) => moneyText(v, p.currency);
    doc
      .font("Helvetica-Bold")
      .fontSize(18)
      .fillColor(INK)
      .text(p.from.name || "GuardOps");
    if (p.from.address) doc.font("Helvetica").fontSize(10).fillColor(MUTED).text(p.from.address);
    doc.moveDown(0.8);
    const title =
      p.status === "draft" ? "DRAFT invoice" : p.status === "void" ? "VOID invoice" : "Invoice";
    doc
      .font("Helvetica-Bold")
      .fontSize(14)
      .fillColor(p.status === "void" ? RED : INK)
      .text(`${title}${p.number ? ` ${p.number}` : ""}`);
    doc.moveDown(0.3);
    row(doc, [
      { text: `To: ${p.company.name}`, at: 0, width: 0.6 },
      { text: `For: ${monthName(p.period)}`, at: 0.6, width: 0.4, align: "right" },
    ]);
    row(doc, [
      { text: `Issued: ${dayText(p.issuedAt)}`, at: 0, width: 0.5, color: MUTED },
      {
        text: `Due: ${dayText(p.dueAt)}`,
        at: 0.5,
        width: 0.5,
        align: "right",
        color: p.status === "issued" ? RED : MUTED,
      },
    ]);
    rule(doc);
    row(
      doc,
      [
        { text: "Item", at: 0, width: 0.72 },
        { text: "Amount", at: 0.72, width: 0.28, align: "right" },
      ],
      { bold: true },
    );
    for (const l of p.lines)
      row(doc, [
        { text: l.description, at: 0, width: 0.72 },
        { text: m(l.amountMinor), at: 0.72, width: 0.28, align: "right" },
      ]);
    rule(doc);
    row(
      doc,
      [
        { text: "Total", at: 0, width: 0.72 },
        { text: m(p.totalMinor), at: 0.72, width: 0.28, align: "right" },
      ],
      { bold: true, size: 12 },
    );
    if (BigInt(p.paidMinor) > 0n) {
      row(doc, [
        { text: "Paid", at: 0, width: 0.72, color: MUTED },
        { text: m(p.paidMinor), at: 0.72, width: 0.28, align: "right", color: MUTED },
      ]);
      row(
        doc,
        [
          { text: "Still to pay", at: 0, width: 0.72 },
          {
            text: m(BigInt(p.totalMinor) - BigInt(p.paidMinor)),
            at: 0.72,
            width: 0.28,
            align: "right",
          },
        ],
        { bold: true },
      );
    }
    if (p.paymentInstructions) {
      doc.moveDown(1);
      doc.font("Helvetica-Bold").fontSize(11).fillColor(INK).text("How to pay");
      doc.font("Helvetica").fontSize(10).fillColor(INK).text(plain2(p.paymentInstructions));
      if (p.number)
        doc
          .fillColor(MUTED)
          .text(`Please quote ${p.number} with your payment.`, { paragraphGap: 4 });
    }
    if (p.footer) {
      doc.moveDown(1);
      doc.font("Helvetica").fontSize(9).fillColor(MUTED).text(plain2(p.footer));
    }
  });
}

/** Keeps line breaks the platform owner typed, drops other odd spaces. */
const plain2 = (s: string) => s.replace(/[^\S\n]/g, " ");
