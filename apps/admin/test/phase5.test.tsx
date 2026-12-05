import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PatrolsPage from "@/app/(agency)/patrols/page";
import { completionTone, ShiftDetail } from "@/components/patrols/shift-detail";
import { messagesByLocale } from "@/i18n/messages";
import { dayRange } from "@/lib/patrols";

const apiMock = vi.fn();
const downloadMock = vi.fn(async () => undefined);
vi.mock("@/lib/api", () => ({
  api: (...args: unknown[]) => apiMock(...args),
  downloadFile: (...args: unknown[]) => downloadMock(...(args as [])),
  errorText: (_e: unknown, fallback: string) => fallback,
}));
let perms: string[] = [];
vi.mock("@/lib/session", () => ({
  useSession: () => ({
    session: { company: { timezone: "Africa/Freetown" } },
    can: (p: string) => perms.includes(p),
  }),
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

function routes(table: Record<string, (path: string, body?: unknown) => unknown>) {
  apiMock.mockImplementation(async (path: string, init?: { method?: string; body?: unknown }) => {
    const key = `${init?.method ?? "GET"} ${path.split("?")[0]}`;
    const h = table[key];
    if (!h) throw new Error(`unexpected ${key}`);
    return h(path, init?.body);
  });
}

const shift = (over: Record<string, unknown> = {}) => ({
  assignmentId: "a1",
  guardId: "g1",
  guardName: "Abu Kamara",
  siteId: "s1",
  siteName: "Wharf Gate",
  postName: "Main post",
  startAt: "2026-12-05T06:00:00.000Z",
  endAt: "2026-12-05T14:00:00.000Z",
  mode: "tick",
  expected: 16,
  completed: 14,
  onTime: 12,
  late: 2,
  missed: 2,
  percent: 88,
  lastPatrolAt: "2026-12-05T13:31:00.000Z",
  issues: 1,
  ...over,
});

beforeEach(() => {
  apiMock.mockReset();
  downloadMock.mockClear();
  perms = ["live.view", "alerts.manage", "reports.read"];
});
afterEach(cleanup);

describe("patrols page (spec §10.6)", () => {
  it("lists today's shifts as done/expected with a coloured %, and opens a shift's rounds", async () => {
    routes({
      "GET /v1/sites": () => [{ id: "s1", name: "Wharf Gate" }],
      "GET /v1/patrols/shifts": () => [
        shift(),
        shift({
          assignmentId: "a2",
          guardName: "Sorie Conteh",
          completed: 5,
          percent: 50,
          issues: 0,
        }),
      ],
      "GET /v1/patrols/shifts/a1": () => ({
        shift: shift(),
        intervalMinutes: 30,
        earlyWindowMinutes: 5,
        graceMinutes: 10,
        timeline: [
          { slot: 1, due: "2026-12-05T06:30:00.000Z", status: "ON_TIME" },
          { slot: 2, due: "2026-12-05T07:00:00.000Z", status: "MISSED" },
          { slot: 3, due: "2026-12-05T07:30:00.000Z", status: "LATE" },
        ],
        logs: [
          {
            id: "l1",
            time: "2026-12-05T06:31:00.000Z",
            slot: 1,
            status: "ON_TIME",
            decision: "accepted",
            reasons: [],
            issues: ["door"],
            comment: "Back gate open",
            distanceM: 0,
            accuracyM: 8,
            checkpoints: 0,
            photoUrl: "https://files.test/p.jpg",
            voiceUrl: "https://files.test/v.m4a",
            voiceSeconds: 9,
          },
        ],
      }),
    });
    render(wrap(<PatrolsPage />));
    const rows = await screen.findAllByTestId("patrol-shift");
    expect(rows).toHaveLength(2);
    expect(
      within(rows[0]!)
        .getByText("14/16 · 88%")
        .closest("[data-status]")
        ?.getAttribute("data-status"),
    ).toBe("warn");
    expect(
      within(rows[1]!)
        .getByText("5/16 · 50%")
        .closest("[data-status]")
        ?.getAttribute("data-status"),
    ).toBe("danger");
    expect(within(rows[0]!).getByText("1 problem")).toBeTruthy();

    fireEvent.click(within(rows[0]!).getByRole("button"));
    const detail = await screen.findByTestId("shift-detail");
    const dots = within(detail).getByRole("list", { name: "Rounds this shift" });
    expect([...dots.querySelectorAll("li")].map((li) => li.getAttribute("data-status"))).toEqual([
      "ON_TIME",
      "MISSED",
      "LATE",
    ]);
    expect(within(detail).getByText("“Back gate open”")).toBeTruthy();
    expect(within(detail).getByAltText("Patrol photo")?.getAttribute("src")).toBe(
      "https://files.test/p.jpg",
    );
    expect(within(detail).getByLabelText("Voice note")?.getAttribute("src")).toBe(
      "https://files.test/v.m4a",
    );

    // The day asked for is the company's day (Freetown = UTC).
    const url = apiMock.mock.calls.find((c) => String(c[0]).startsWith("/v1/patrols/shifts?"))![0];
    expect(url).toContain(
      `from=${encodeURIComponent(dayRange(new Date().toISOString().slice(0, 10), "Africa/Freetown").from)}`,
    );
  });

  it("completion by site, problems feed filtered by type, and the spreadsheet export", async () => {
    routes({
      "GET /v1/sites": () => [],
      "GET /v1/patrols/shifts": () => [],
      "GET /v1/patrols/summary": () => [
        {
          key: "s1",
          label: "Wharf Gate",
          shifts: 7,
          expected: 112,
          completed: 104,
          late: 6,
          missed: 8,
          percent: 93,
        },
      ],
      "GET /v1/patrols/issues": (path) => ({
        items: String(path).includes("type=fire")
          ? []
          : [
              {
                id: "l9",
                time: "2026-12-05T09:00:00.000Z",
                assignmentId: "a1",
                guardId: "g1",
                guardName: "Abu Kamara",
                siteId: "s1",
                siteName: "Wharf Gate",
                issues: ["suspicious"],
                comment: "Two men at the fence",
                photoUrl: null,
                voiceUrl: null,
                voiceSeconds: null,
              },
            ],
        nextBefore: null,
      }),
    });
    render(wrap(<PatrolsPage />));
    await screen.findByText("No patrols for this day yet.");

    fireEvent.click(screen.getByRole("tab", { name: "Completion" }));
    const row = await screen.findByTestId("summary-row");
    expect(within(row).getByText("104/112")).toBeTruthy();
    expect(within(row).getByText("93%").closest("[data-status]")?.getAttribute("data-status")).toBe(
      "ok",
    );

    fireEvent.click(screen.getByRole("tab", { name: "Problems reported" }));
    const item = await screen.findByTestId("issue-item");
    expect(within(item).getByText("Someone suspicious")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("All problems"), { target: { value: "fire" } });
    await screen.findByText("No problems reported.");

    fireEvent.click(screen.getByRole("button", { name: /Download spreadsheet/ }));
    await waitFor(() => expect(downloadMock).toHaveBeenCalled());
    expect(String((downloadMock.mock.calls[0] as unknown[])[0])).toMatch(
      /^\/v1\/patrols\/export\.csv\?from=/,
    );
  });

  it("alerts can be marked handled by people allowed to; others only see them", async () => {
    const alert = {
      id: "al1",
      kind: "patrol_missed",
      priority: "high",
      siteId: "s1",
      siteName: "Wharf Gate",
      guardId: "g1",
      guardName: "Abu Kamara",
      assignmentId: "a1",
      data: { streak: 3 },
      createdAt: "2026-12-05T08:00:00.000Z",
      resolvedAt: null,
    };
    const resolved: string[] = [];
    routes({
      "GET /v1/sites": () => [],
      "GET /v1/patrols/shifts": () => [],
      "GET /v1/alerts": () => [alert],
      "POST /v1/alerts/al1/resolve": () => {
        resolved.push("al1");
        return { ok: true };
      },
    });
    render(wrap(<PatrolsPage />));
    fireEvent.click(screen.getByRole("tab", { name: "Alerts" }));
    const item = await screen.findByTestId("alert-item");
    expect(within(item).getByText("Missed patrols")).toBeTruthy();
    expect(within(item).getByText(/3 missed in a row/)).toBeTruthy();
    fireEvent.click(within(item).getByRole("button", { name: /Mark as handled/ }));
    await screen.findByText("No open alerts.");
    expect(resolved).toEqual(["al1"]);

    cleanup();
    perms = ["live.view"];
    render(wrap(<PatrolsPage />));
    fireEvent.click(screen.getByRole("tab", { name: "Alerts" }));
    const again = await screen.findByTestId("alert-item");
    expect(within(again).queryByRole("button", { name: /Mark as handled/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Download spreadsheet/ })).toBeNull();
  });

  it("colours: green ≥ 90 %, amber 70–89 %, red below, grey before any round closed", () => {
    expect([
      completionTone(95),
      completionTone(90),
      completionTone(89),
      completionTone(70),
      completionTone(69),
      completionTone(null),
    ]).toEqual(["ok", "ok", "warn", "warn", "danger", "idle"]);
  });

  it("a shift that can't load says so in plain words", async () => {
    apiMock.mockRejectedValue(new Error("boom"));
    render(wrap(<ShiftDetail assignmentId="x" timezone="UTC" />));
    expect(await screen.findByText(messagesByLocale.en.common.error)).toBeTruthy();
  });
});
