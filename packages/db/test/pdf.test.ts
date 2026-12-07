import { describe, expect, it } from "vitest";
import {
  dailyReportPdf,
  invoicePdf,
  moneyText,
  monthName,
  payLineLabel,
  payslipPdf,
} from "../src/pdf";

describe("PDFs (payslip, daily client report)", () => {
  it("formats money from minor units without floats", () => {
    expect(moneyText(289792n, "SLE")).toBe("SLE 2,897.92");
    expect(moneyText("-10000", "SLE")).toBe("-SLE 100.00");
    expect(monthName("2026-11")).toBe("November 2026");
  });

  it("names pay lines in plain English", () => {
    expect(payLineLabel({ code: "SALARY", quantity: 30, detail: { daysInMonth: 30 } })).toBe(
      "Salary (30 of 30 days)",
    );
    expect(
      payLineLabel({
        code: "ADJUSTMENT_DEDUCT",
        quantity: 1,
        detail: { description: "Loan", instalment: 2, instalments: 3 },
      }),
    ).toBe("Loan (2 of 3)");
  });

  it("builds a payslip PDF", async () => {
    const pdf = await payslipPdf({
      company: { name: "Lion Guard Ltd" },
      period: "2026-11",
      currency: "SLE",
      staff: {
        fullName: "Fatmata Kamara",
        badgeNumber: "G-001",
        site: "Aberdeen Bank",
        payoutMethod: "mobile_money",
        payoutProvider: "Orange Money",
        payoutAccount: "076000111",
      },
      baseMinor: "300000",
      addedMinor: "0",
      takenOffMinor: "10208",
      grossMinor: "300000",
      netMinor: "289792",
      summary: {
        daysWorked: 12,
        absentDays: 1,
        leaveDays: 1,
        lateMinutes: 20,
        extraShifts: 0,
        missedPatrols: 0,
      },
      dailyWages: [{ from: "2026-11-01", to: "2026-11-30", dailyWageMinor: "10000", divisor: 30 }],
      lines: [
        {
          code: "SALARY",
          amountMinor: "300000",
          date: "2026-11-01",
          assignmentId: null,
          adjustmentId: null,
          quantity: 30,
          detail: { daysInMonth: 30 },
          waived: null,
        },
        {
          code: "ABSENT",
          amountMinor: "0",
          date: "2026-11-11",
          assignmentId: null,
          adjustmentId: null,
          quantity: 1,
          detail: {},
          waived: { reason: "Hospital note", originalMinor: "-10000" },
        },
        {
          code: "LATE",
          amountMinor: "-208",
          date: "2026-11-12",
          assignmentId: null,
          adjustmentId: null,
          quantity: 20,
          detail: {},
          waived: null,
        },
      ],
      note: "Closed on 2026-12-01",
    });
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pdf.length).toBeGreaterThan(1500);
  });

  it("builds a daily client report PDF, also with nothing booked", async () => {
    const pdf = await dailyReportPdf({
      company: { name: "Lion Guard Ltd" },
      client: { name: "Aberdeen Bank" },
      date: "2026-12-05",
      sites: [
        {
          name: "Head office",
          shifts: [
            {
              guard: "Fatmata Kamara",
              planned: "07:00–19:00",
              status: "Completed",
              clockIn: "06:58",
              clockOut: "19:02",
              lateMinutes: 0,
              patrols: "11/12",
            },
            {
              guard: "Ibrahim Sesay",
              planned: "19:00–07:00",
              status: "Absent",
              clockIn: null,
              clockOut: null,
              lateMinutes: 0,
              patrols: null,
            },
          ],
          issues: [{ time: "21:14", text: "Gate light not working" }],
        },
      ],
    });
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    const empty = await dailyReportPdf({
      company: { name: "X" },
      client: { name: "Y" },
      date: "2026-12-05",
      sites: [],
    });
    expect(empty.subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("builds an invoice PDF (issued, part paid; and a draft without payment details)", async () => {
    const base = {
      from: { name: "GuardOps", address: "Freetown, Sierra Leone" },
      company: { name: "Lion Guard Ltd" },
      period: "2026-11",
      currency: "SLE",
      lines: [
        {
          description: "Standard plan: average 41.27 active guards a day × SLE 50.00 per guard",
          amountMinor: "206350",
        },
        { description: "Pilot discount", amountMinor: "-6350" },
      ],
      totalMinor: "200000",
    };
    const issued = await invoicePdf({
      ...base,
      number: "INV-2026-000001",
      status: "issued",
      issuedAt: new Date("2026-12-02T09:00:00Z"),
      dueAt: new Date("2026-12-16T09:00:00Z"),
      paidMinor: "50000",
      paymentInstructions: ["Bank: Example Bank", "Account: 0000000000"].join("\n"),
      footer: "Thank you for your business.",
    });
    expect(issued.subarray(0, 5).toString()).toBe("%PDF-");
    expect(issued.length).toBeGreaterThan(1500);
    const draft = await invoicePdf({
      ...base,
      number: null,
      status: "draft",
      issuedAt: null,
      dueAt: null,
      paidMinor: "0",
      paymentInstructions: "",
      footer: "",
    });
    expect(draft.subarray(0, 5).toString()).toBe("%PDF-");
  });
});
