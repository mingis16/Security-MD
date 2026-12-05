import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CheckingPage from "@/app/(agency)/checking/page";
import { FixTimes } from "@/components/checking/fix-times";
import { ReferencePhoto } from "@/components/checking/reference-photo";
import { type EventDetail, ReviewDetail } from "@/components/checking/review-detail";
import { AppShell } from "@/components/shell/app-shell";
import { ClockIns, type ClockInItem } from "@/components/staff/clock-ins";
import { messagesByLocale } from "@/i18n/messages";

const apiMock = vi.fn();
vi.mock("@/lib/api", () => {
  class ApiError extends Error {
    constructor(
      readonly status: number,
      readonly fieldErrors: Record<string, string> = {},
    ) {
      super("api");
    }
  }
  return {
    api: (...args: unknown[]) => apiMock(...args),
    ApiError,
    errorText: (_e: unknown, fallback: string) => fallback,
  };
});
// The real map needs WebGL; the test only checks what is passed to it.
vi.mock("@/components/map/site-map", () => ({
  SiteMap: (p: { points?: { label: string }[] }) => (
    <div data-testid="map">{(p.points ?? []).map((x) => x.label).join(",")}</div>
  ),
}));
vi.mock("next/navigation", () => ({ usePathname: () => "/home" }));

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

/** Routes api(path, init) to a handler per "METHOD path" (query strings stripped). */
function routes(table: Record<string, (body?: unknown) => unknown>) {
  apiMock.mockImplementation(async (path: string, init?: { method?: string; body?: unknown }) => {
    const key = `${init?.method ?? "GET"} ${path.split("?")[0]}`;
    const h = table[key];
    if (!h) throw new Error(`unexpected ${key}`);
    return h(init?.body);
  });
}

beforeEach(() => {
  apiMock.mockReset();
});
afterEach(cleanup);

const queueEvent = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  type: "CLOCK_IN",
  trustedTime: "2026-12-05T07:02:00.000Z",
  guardId: "g1",
  guardName: `Guard ${id}`,
  badgeNumber: "G-001",
  siteName: "Main Gate",
  decision: "flagged",
  score: 70,
  reasons: ["OUTSIDE_BOUNDARY"],
  sampled: false,
  wasOffline: false,
  ...over,
});

const detail = (over: Partial<EventDetail> = {}): EventDetail => ({
  id: "e1",
  type: "CLOCK_IN",
  trustedTime: "2026-12-05T07:02:00.000Z",
  timeSource: "server",
  clientTime: null,
  guardId: "g1",
  guardName: "Musa Kamara",
  badgeNumber: "G-001",
  siteName: "Main Gate",
  boundary: null,
  location: [-13.23, 8.48],
  accuracyM: 12,
  distanceM: 240,
  wasOffline: false,
  livenessResult: "passed",
  decision: "flagged",
  score: 70,
  reasons: ["OUTSIDE_BOUNDARY", "QR_ONLY"],
  sampled: false,
  selfie: { status: "kept", url: "https://files.example/selfie.jpg" },
  referencePhoto: { status: "kept", url: "https://files.example/face.jpg" },
  shift: { startAt: "2026-12-05T07:00:00.000Z", endAt: "2026-12-05T19:00:00.000Z" },
  reviews: [],
  ...over,
});

describe("Needs checking → one clock-in", () => {
  it("shows the clock-in photo beside the registered photo, the map and the reasons", async () => {
    routes({ "GET /v1/attendance/events/e1": () => detail() });
    render(wrap(<ReviewDetail eventId="e1" onDone={() => undefined} />));
    const panel = await screen.findByTestId("review-detail");
    const imgs = within(panel).getAllByRole("img");
    expect(imgs.map((i) => i.getAttribute("src"))).toEqual([
      "https://files.example/selfie.jpg",
      "https://files.example/face.jpg",
    ]);
    expect(screen.getByTestId("map").textContent).toBe("Guard");
    expect(panel.textContent).toContain("240 m outside the site");
    expect(panel.textContent).toContain("Outside the site");
    expect(panel.textContent).toContain("Only the post's code proves the place");
  });

  it("refusing needs a reason; approving does not", async () => {
    const posted: unknown[] = [];
    const onDone = vi.fn();
    routes({
      "GET /v1/attendance/events/e1": () => detail(),
      "POST /v1/attendance/events/e1/review": (b) => {
        posted.push(b);
        return { ok: true };
      },
    });
    render(wrap(<ReviewDetail eventId="e1" onDone={onDone} />));
    fireEvent.click(await screen.findByRole("button", { name: /refuse/i }));
    expect(posted).toHaveLength(0);
    expect(screen.getByRole("textbox").getAttribute("aria-invalid")).toBe("true");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Not the same person" } });
    fireEvent.click(screen.getByRole("button", { name: /refuse/i }));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(posted).toEqual([{ outcome: "rejected", note: "Not the same person" }]);
  });

  it("no buttons for a clock-in the server already refused (use Fix times instead)", async () => {
    routes({
      "GET /v1/attendance/events/e1": () =>
        detail({ decision: "rejected", reasons: ["MOCK_LOCATION"] }),
    });
    render(wrap(<ReviewDetail eventId="e1" onDone={() => undefined} />));
    await screen.findByTestId("review-detail");
    expect(screen.queryByRole("button", { name: /approve/i })).toBeNull();
  });
});

describe("Needs checking page", () => {
  it("lists flagged and random clock-ins and new face photos; approves the selected ones at once", async () => {
    const bulk: unknown[] = [];
    routes({
      "GET /v1/sites": () => [{ id: "s1", name: "Main Gate" }],
      "GET /v1/review-queue": () => ({
        events: [
          queueEvent("e1"),
          queueEvent("e2", { decision: "accepted", sampled: true, reasons: [] }),
        ],
        referencePhotos: [
          { guardId: "g9", guardName: "Aminata Sesay", badgeNumber: "G-009", submittedAt: null },
        ],
        nextBefore: null,
      }),
      "GET /v1/staff/g9/reference-photo": () => ({
        status: "pending",
        updatedAt: null,
        approved: null,
        pending: { status: "kept", url: "https://files.example/new.jpg" },
      }),
      "POST /v1/attendance/reviews": (b) => {
        bulk.push(b);
        return { approved: 2, skipped: 0 };
      },
    });
    render(wrap(<CheckingPage />));
    const items = await screen.findAllByTestId("queue-item");
    expect(items).toHaveLength(2);
    expect(items[0]!.textContent).toContain("Check");
    expect(items[1]!.textContent).toContain("Random check");
    expect((await screen.findByTestId("reference-photo")).textContent).toContain(
      "Waiting for approval",
    );

    fireEvent.click(screen.getByRole("checkbox", { name: /select all/i }));
    fireEvent.click(screen.getByRole("button", { name: /approve 2/i }));
    await waitFor(() => expect(screen.queryAllByTestId("queue-item")).toHaveLength(0));
    expect(bulk).toEqual([{ eventIds: ["e1", "e2"] }]);
    expect(screen.getByRole("status").textContent).toContain("2 approved.");
  });

  it("filters by site, reason and kind", async () => {
    routes({
      "GET /v1/sites": () => [{ id: "s1", name: "Main Gate" }],
      "GET /v1/review-queue": () => ({ events: [], referencePhotos: [], nextBefore: null }),
    });
    render(wrap(<CheckingPage />));
    expect(await screen.findByText("Nothing to check. Well done!")).toBeTruthy();
    await screen.findByRole("option", { name: "Main Gate" });
    fireEvent.change(screen.getByRole("combobox", { name: "All sites" }), {
      target: { value: "s1" },
    });
    fireEvent.change(screen.getByRole("combobox", { name: "All reasons" }), {
      target: { value: "POOR_ACCURACY" },
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Everything" }), {
      target: { value: "sampled" },
    });
    await waitFor(() =>
      expect(apiMock).toHaveBeenLastCalledWith(
        "/v1/review-queue?site=s1&reason=POOR_ACCURACY&kind=sampled",
      ),
    );
    // Reasons the server always refuses never reach this list, so they are not offered.
    expect(screen.queryByRole("option", { name: "Fake GPS app found" })).toBeNull();
  });
});

describe("registered face photo", () => {
  it("approves a waiting photo; refusing needs a reason", async () => {
    const posted: unknown[] = [];
    routes({
      "GET /v1/staff/g9/reference-photo": () => ({
        status: "pending",
        updatedAt: null,
        approved: { status: "kept", url: "https://files.example/old.jpg" },
        pending: { status: "kept", url: "https://files.example/new.jpg" },
      }),
      "POST /v1/staff/g9/reference-photo/review": (b) => {
        posted.push(b);
        return { ok: true };
      },
    });
    render(wrap(<ReferencePhoto guardId="g9" canReview />));
    const card = await screen.findByTestId("reference-photo");
    expect(within(card).getAllByRole("img")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: /not right/i }));
    expect(posted).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: /it's them/i }));
    await waitFor(() => expect(posted).toEqual([{ outcome: "approved" }]));
  });

  it("people who can only look see no buttons", async () => {
    routes({
      "GET /v1/staff/g9/reference-photo": () => ({
        status: "pending",
        updatedAt: null,
        approved: null,
        pending: { status: "kept", url: "https://files.example/new.jpg" },
      }),
    });
    render(wrap(<ReferencePhoto guardId="g9" canReview={false} />));
    await screen.findByTestId("reference-photo");
    expect(screen.queryByRole("button")).toBeNull();
  });
});

const clockIn = (over: Partial<ClockInItem>): ClockInItem => ({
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
  selfie: null,
  assignmentId: "a1",
  sampled: false,
  qrResult: null,
  review: null,
  ...over,
});

describe("fix times", () => {
  const attendance = {
    startAt: "2026-12-04T07:00:00.000Z",
    endAt: "2026-12-04T19:00:00.000Z",
    clockIn: { time: "2026-12-04T07:02:00.000Z", source: "event" },
    clockOut: null,
    original: { clockIn: "2026-12-04T07:02:00.000Z", clockOut: null },
    lateMinutes: null,
    earlyLeaveMinutes: null,
    corrections: [],
  };

  it("only people allowed to correct see Fix times; the manager's check shows on each clock-in", async () => {
    routes({
      "GET /v1/staff/g1/attendance": () => ({
        items: [clockIn({ review: "approved", decision: "flagged" })],
        nextBefore: null,
      }),
    });
    const { unmount } = render(wrap(<ClockIns guardId="g1" />));
    const card = await screen.findByTestId("clock-in");
    expect(card.textContent).toContain("Checked: OK");
    expect(screen.queryByRole("button", { name: /fix times/i })).toBeNull();
    unmount();
    render(wrap(<ClockIns guardId="g1" canCorrect />));
    expect(await screen.findByRole("button", { name: /fix times/i })).toBeTruthy();
  });

  it("adds a missed clock-out with a reason, and shows the app time beside the time used for pay", async () => {
    const posted: unknown[] = [];
    let current: Record<string, unknown> = attendance;
    routes({
      "GET /v1/assignments/a1/attendance": () => current,
      "POST /v1/assignments/a1/corrections": (b) => {
        posted.push(b);
        current = {
          ...attendance,
          clockOut: { time: "2026-12-04T19:00:00.000Z", source: "correction" },
          corrections: [
            {
              id: "c1",
              kind: "set_out",
              correctedTime: "2026-12-04T19:00:00.000Z",
              reason: "Phone battery died",
              createdAt: "2026-12-05T08:00:00.000Z",
              createdByName: "Ops Manager",
            },
          ],
        };
        return { ok: true };
      },
    });
    render(wrap(<FixTimes assignmentId="a1" />));
    const panel = await screen.findByTestId("fix-times");
    fireEvent.change(within(panel).getByRole("combobox"), { target: { value: "set_out" } });
    fireEvent.change(screen.getByLabelText("Reason"), { target: { value: "Phone battery died" } });
    fireEvent.click(screen.getByRole("button", { name: /save fix/i }));
    await waitFor(() => expect(posted).toHaveLength(1));
    const body = posted[0] as { kind: string; time: string; reason: string };
    expect(body.kind).toBe("set_out");
    expect(body.reason).toBe("Phone battery died");
    expect(new Date(body.time).toISOString()).toBe(body.time);
    await waitFor(() => expect(panel.textContent).toContain("Fixed"));
    expect(panel.textContent).toContain("Phone battery died (Ops Manager)");
  });

  it("removing a time sends no time", async () => {
    const posted: unknown[] = [];
    routes({
      "GET /v1/assignments/a1/attendance": () => attendance,
      "POST /v1/assignments/a1/corrections": (b) => {
        posted.push(b);
        return { ok: true };
      },
    });
    render(wrap(<FixTimes assignmentId="a1" />));
    const panel = await screen.findByTestId("fix-times");
    fireEvent.change(within(panel).getByRole("combobox"), { target: { value: "clear_in" } });
    expect(screen.queryByLabelText("New time")).toBeNull();
    fireEvent.change(screen.getByLabelText("Reason"), {
      target: { value: "Clocked in by mistake" },
    });
    fireEvent.click(screen.getByRole("button", { name: /save fix/i }));
    await waitFor(() =>
      expect(posted).toEqual([{ kind: "clear_in", time: null, reason: "Clocked in by mistake" }]),
    );
  });
});

describe("menu", () => {
  it("shows Needs checking with a count, and hides it for people who can't check", () => {
    const { unmount } = render(wrap(<AppShell checkingCount={7}>x</AppShell>));
    const link = screen.getAllByRole("link", { name: /needs checking/i })[0]!;
    expect(link.getAttribute("href")).toBe("/checking");
    expect(link.textContent).toContain("7");
    unmount();
    render(wrap(<AppShell hidden={["checking"]}>x</AppShell>));
    expect(screen.queryByRole("link", { name: /needs checking/i })).toBeNull();
  });
});
