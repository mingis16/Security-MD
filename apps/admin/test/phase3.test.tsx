import { VERIFICATION_REASONS } from "@guardops/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClockIns, type ClockInItem } from "@/components/staff/clock-ins";
import { SendAppCard, spacedCode } from "@/components/staff/send-app-card";
import { messagesByLocale } from "@/i18n/messages";

const apiMock = vi.fn();
vi.mock("@/lib/api", () => ({
  api: (...args: unknown[]) => apiMock(...args),
  errorText: (_e: unknown, fallback: string) => fallback,
}));

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider
    locale="en"
    messages={messagesByLocale.en}
    timeZone="UTC"
    now={new Date()}
  >
    {ui}
  </NextIntlClientProvider>
);

beforeEach(() => apiMock.mockReset());
afterEach(cleanup);

describe("send the app to a guard", () => {
  it("makes a one-time code and shares it by WhatsApp and SMS with the guard's number", async () => {
    apiMock.mockResolvedValue({
      code: "12345678",
      expiresAt: new Date(Date.now() + 72 * 3600_000).toISOString(),
    });
    render(wrap(<SendAppCard guardId="g1" guardName="Musa Kamara" phone="+232 76 123456" />));
    fireEvent.click(screen.getByRole("button", { name: /make a code/i }));
    expect((await screen.findByTestId("activation-code")).textContent).toBe("1234 5678");
    expect(apiMock).toHaveBeenCalledWith("/v1/staff/g1/activation-code", { method: "POST" });
    const wa = screen.getByRole("link", { name: /whatsapp/i }).getAttribute("href")!;
    expect(wa.startsWith("https://wa.me/23276123456?text=")).toBe(true);
    const text = decodeURIComponent(wa.split("?text=")[1]!);
    expect(text).toContain("Musa Kamara");
    expect(text).toContain("1234 5678");
    expect(screen.getByRole("link", { name: /sms/i }).getAttribute("href")).toMatch(
      /^sms:\+232 76 123456\?body=/,
    );
  });

  it("spaces the code so it is easy to read out", () => {
    expect(spacedCode("00012345")).toBe("0001 2345");
  });
});

const item = (over: Partial<ClockInItem>): ClockInItem => ({
  id: "e1",
  type: "CLOCK_IN",
  trustedTime: "2026-12-04T07:02:00.000Z",
  timeSource: "server",
  serverReceivedAt: "2026-12-04T07:02:01.000Z",
  siteName: "Main Gate",
  location: [-13.23, 8.48],
  accuracyM: 12,
  distanceM: 0,
  wasOffline: false,
  livenessResult: "passed",
  decision: "accepted",
  score: 100,
  reasons: [],
  selfie: { status: "kept", url: "https://files.example/selfie.jpg" },
  assignmentId: null,
  sampled: false,
  qrResult: null,
  review: null,
  ...over,
});

describe("guard profile → clock-ins", () => {
  it("shows the photo, the decision and the reasons in plain words", async () => {
    apiMock.mockResolvedValue({
      items: [
        item({}),
        item({
          id: "e2",
          type: "CLOCK_OUT",
          decision: "flagged",
          reasons: ["OUTSIDE_BOUNDARY", "TIME_UNVERIFIED"],
          distanceM: 240,
          timeSource: "unverified",
          wasOffline: true,
          selfie: { status: "deleted", url: null },
        }),
      ],
      nextBefore: null,
    });
    render(wrap(<ClockIns guardId="g1" />));
    const cards = await screen.findAllByTestId("clock-in");
    expect(cards).toHaveLength(2);
    const [ok, flagged] = cards as [HTMLElement, HTMLElement];
    expect(within(ok).getByRole("img").getAttribute("src")).toBe(
      "https://files.example/selfie.jpg",
    );
    expect(ok.textContent).toContain("OK");
    expect(ok.textContent).toContain("Inside the site");
    expect(flagged.textContent).toContain("Check");
    expect(flagged.textContent).toContain("Outside the site");
    expect(flagged.textContent).toContain("Time could not be checked");
    expect(flagged.textContent).toContain("240 m outside the site");
    expect(flagged.textContent).toContain("Sent later (no signal)");
    expect(flagged.textContent).toContain("Photo deleted");
    expect(apiMock).toHaveBeenCalledWith("/v1/staff/g1/attendance");
  });

  it("has plain words for every reason the server can give", () => {
    const words = messagesByLocale.en.attendance.reason as Record<string, string>;
    for (const r of VERIFICATION_REASONS) expect(words[r], r).toBeTruthy();
  });

  it("loads older clock-ins on request", async () => {
    apiMock
      .mockResolvedValueOnce({ items: [item({})], nextBefore: "2026-12-04T07:02:00.000Z" })
      .mockResolvedValueOnce({ items: [item({ id: "e0" })], nextBefore: null });
    render(wrap(<ClockIns guardId="g1" />));
    fireEvent.click(await screen.findByRole("button", { name: /show older/i }));
    await waitFor(() => expect(screen.getAllByTestId("clock-in")).toHaveLength(2));
    expect(apiMock).toHaveBeenLastCalledWith(
      "/v1/staff/g1/attendance?before=2026-12-04T07%3A02%3A00.000Z",
    );
    expect(screen.queryByRole("button", { name: /show older/i })).toBeNull();
  });
});
