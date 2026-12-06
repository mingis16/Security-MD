import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { cleanup, fireEvent, render, screen } from "@testing-library/react-native";
import { PHOTO_CONSENT_VERSION } from "@guardops/shared";
import i18n from "../src/i18n";
import en from "../messages/en.json";
import fr from "../messages/fr.json";
import kri from "../messages/kri.json";
import PayScreen from "../app/(tabs)/pay";
import PhotoConsentScreen from "../app/photo-consent";
import { addMonths, lineText, moneyText, type MyPay, payWords } from "../src/lib/my-pay";

const mockApi = jest.fn<(method: string, path: string, body?: unknown) => Promise<unknown>>();
jest.mock("../src/lib/api", () => {
  class ApiError extends Error {
    status = 0;
  }
  return {
    api: (method: string, path: string, body?: unknown) => mockApi(method, path, body),
    ApiError,
    isOffline: (e: unknown) => e instanceof TypeError,
  };
});
const mockKv = new Map<string, string>();
jest.mock("../src/lib/services", () => ({
  kv: {
    get: async (k: string) => mockKv.get(k) ?? null,
    set: async (k: string, v: string) => void mockKv.set(k, v),
  },
  cachedHelp: () => null,
}));
jest.mock("../src/lib/actions", () => ({ sendSos: jest.fn() }));
jest.mock("expo-router", () => {
  const { useEffect } = jest.requireActual<{ useEffect: (f: () => void, d: unknown[]) => void }>(
    "react",
  );
  return {
    router: { replace: jest.fn(), push: jest.fn() },
    useFocusEffect: (cb: () => void) => useEffect(cb, [cb]),
  };
});
const mockSpeak = jest.fn<(words: string, opts?: unknown) => void>();
jest.mock("expo-speech", () => ({
  speak: (w: string, o?: unknown) => mockSpeak(w, o),
  stop: () => undefined,
}));

const thisMonth = new Intl.DateTimeFormat("en-CA", {
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  year: "numeric",
  month: "2-digit",
})
  .format(new Date())
  .slice(0, 7);
const lastMonth = addMonths(thisMonth, -1);

function myPay(over: Partial<MyPay["pay"]> = {}, period = thisMonth): MyPay {
  return {
    period,
    status: period === thisMonth ? "open" : "locked",
    currency: "SLE",
    pay: {
      ok: true,
      payslipId: null,
      baseMinor: "300000",
      addedMinor: "20000",
      takenOffMinor: "35000",
      netMinor: "285000",
      estimate: period === thisMonth,
      summary: {
        daysWorked: 20,
        absentDays: 1,
        leaveDays: 0,
        lateMinutes: 15,
        missedPatrols: 0,
        extraShifts: 0,
        pendingShifts: 3,
      },
      lines: [
        {
          code: "SALARY",
          amountMinor: "300000",
          date: null,
          quantity: 30,
          detail: {},
          waived: null,
        },
        {
          code: "ABSENT",
          amountMinor: "-10000",
          date: `${period}-04`,
          quantity: 1,
          detail: {},
          waived: null,
        },
        {
          code: "LATE",
          amountMinor: "0",
          date: `${period}-05`,
          quantity: 15,
          detail: {},
          waived: { reason: "Bus broke down", originalMinor: "-2500" },
        },
        {
          code: "ADJUSTMENT_DEDUCT",
          amountMinor: "-25000",
          date: null,
          quantity: 1,
          detail: {
            kind: "advance",
            description: "",
            instalment: 1,
            instalments: 2,
            totalMinor: "50000",
          },
          waived: null,
        },
        {
          code: "ADJUSTMENT_ADD",
          amountMinor: "20000",
          date: null,
          quantity: 1,
          detail: {
            kind: "bonus",
            description: "Christmas bonus",
            instalment: 1,
            instalments: 1,
            totalMinor: "20000",
          },
          waived: null,
        },
      ],
      ...over,
    },
    payslips: [{ id: "ps1", period: lastMonth, netMinor: "289792", currency: "SLE" }],
    questions: [
      {
        id: "q1",
        period: lastMonth,
        message: "Why was I marked absent?",
        createdAt: new Date().toISOString(),
        answeredAt: new Date().toISOString(),
        answer: "You were at the clinic; we waived it.",
      },
    ],
  };
}

afterEach(() => cleanup());
beforeEach(async () => {
  mockApi.mockReset();
  mockSpeak.mockReset();
  mockKv.clear();
  await i18n.changeLanguage("en");
});

describe("My Pay helpers (Phase 8)", () => {
  const t = i18n.getFixedT("en");

  it("formats money from minor units with no floats", () => {
    expect(moneyText("289792", "SLE", "en")).toMatch(/2,897\.92/);
    expect(moneyText(null, "SLE", "en")).toBe("—");
    expect(addMonths("2026-01", -1)).toBe("2025-12");
    expect(addMonths("2026-12", 1)).toBe("2027-01");
  });

  it("explains each line in plain words", () => {
    const lines = myPay().pay.lines;
    expect(lineText(t, lines[1]!)).toBe("Absent (days: 1)");
    expect(lineText(t, lines[2]!)).toBe("Late (15 min)");
    expect(lineText(t, lines[3]!)).toBe("Salary advance (part 1 of 2)");
    expect(lineText(t, lines[4]!)).toBe("Christmas bonus");
  });

  it("reads the take-home first, then salary, added, taken off and the days", () => {
    const words = payWords(t, myPay(), "en");
    expect(words).toMatch(/^So far in .+ you have SLE.?2,850\.00\. It is not final yet\. Salary/);
    expect(words).toContain("Taken off SLE");
    expect(words).toContain("Days worked: 20");
    expect(words).toContain("Days absent: 1");
    expect(words).toContain("Minutes late: 15");
    expect(payWords(t, myPay({}, lastMonth), "en")).toMatch(/^In .+ you get SLE/);
    expect(payWords(t, myPay({ ok: false, lines: [] }), "en")).toContain(
      "Your salary is not set yet",
    );
  });
});

describe("My Pay screen (Phase 8)", () => {
  it("shows the take-home in big numbers, why, and past payslips — and reads it aloud", async () => {
    mockApi.mockImplementation(async (_m, path) =>
      path.includes(lastMonth) ? myPay({}, lastMonth) : myPay(),
    );
    await render(<PayScreen />);
    expect(await screen.findByText(/2,850\.00/)).toBeTruthy();
    expect(screen.getByText("Not final yet")).toBeTruthy();
    expect(screen.getAllByTestId("pay-line")).toHaveLength(4);
    expect(screen.getByText("Forgiven: Bus broke down")).toBeTruthy();
    expect(screen.getByText("Answer: You were at the clinic; we waived it.")).toBeTruthy();
    await fireEvent.press(screen.getByLabelText("Read aloud"));
    expect(mockSpeak.mock.calls[0]![0]).toMatch(/^So far in/);
  });

  it("opens a past payslip's month", async () => {
    mockApi.mockImplementation(async (_m, path) =>
      path.includes(lastMonth) ? myPay({}, lastMonth) : myPay(),
    );
    await render(<PayScreen />);
    await screen.findByText(/2,850\.00/);
    await fireEvent.press(screen.getByTestId("past-payslip"));
    expect(await screen.findByText("Final")).toBeTruthy();
    expect(mockApi).toHaveBeenLastCalledWith("GET", `/v1/me/pay?period=${lastMonth}`, undefined);
  });

  it("works offline from the last copy on the phone", async () => {
    mockKv.set(`pay.cache.${thisMonth}`, JSON.stringify(myPay()));
    mockApi.mockRejectedValue(new TypeError("Network request failed"));
    await render(<PayScreen />);
    expect(await screen.findByText(en.myPay.offline)).toBeTruthy();
    expect(screen.getByText(/2,850\.00/)).toBeTruthy();
  });

  it("asks about my pay", async () => {
    mockApi.mockImplementation(async (m) => (m === "POST" ? { id: "q2" } : myPay()));
    await render(<PayScreen />);
    await screen.findByText(/2,850\.00/);
    await fireEvent.press(screen.getByTestId("ask-open"));
    await fireEvent.changeText(await screen.findByTestId("ask-input"), "  Where is my bonus?  ");
    await fireEvent.press(screen.getByTestId("ask-send"));
    expect(mockApi).toHaveBeenCalledWith("POST", "/v1/me/pay/questions", {
      period: thisMonth,
      message: "Where is my bonus?",
    });
    expect(await screen.findByText(en.myPay.sent)).toBeTruthy();
  });

  it("says plainly when there is no salary yet", async () => {
    mockApi.mockResolvedValue(myPay({ ok: false, problem: "no_salary", lines: [] }));
    await render(<PayScreen />);
    expect(await screen.findByTestId("pay-problem")).toBeTruthy();
  });
});

describe("Photo consent v2 (Phase 8)", () => {
  it("tells guards clients may see their clock-in photo, and records the new version", async () => {
    expect(PHOTO_CONSENT_VERSION).toBe(2);
    mockApi.mockResolvedValue({ version: 2 });
    await render(<PhotoConsentScreen />);
    expect(screen.getByText(en.photoConsent.clients)).toBeTruthy();
    await fireEvent.press(screen.getByTestId("photo-consent-agree"));
    expect(mockApi).toHaveBeenCalledWith("POST", "/v1/me/consents/photo", { version: 2 });
  });

  it("activation text says it too, in every language", () => {
    expect(en.activate.consentBody).toMatch(/client/i);
    expect(fr.activate.consentBody).toMatch(/client/i);
    expect(kri.activate.consentBody).toMatch(/kliɛnt/);
  });

  it("French and Krio have every My Pay and photo text", () => {
    const keys = (o: object, p = ""): string[] =>
      Object.entries(o).flatMap(([k, v]) =>
        v && typeof v === "object" ? keys(v as object, `${p}${k}.`) : [`${p}${k}`],
      );
    for (const lang of [fr, kri]) {
      expect(keys(lang.myPay).sort()).toEqual(keys(en.myPay).sort());
      expect(keys(lang.photoConsent).sort()).toEqual(keys(en.photoConsent).sort());
    }
  });
});
