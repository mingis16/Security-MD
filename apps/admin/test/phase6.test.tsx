import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { LiveGuard, LiveSnapshot, TodayPage as TodayData } from "@guardops/shared";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import LiveMapPage from "@/app/(agency)/live-map/page";
import TodayPage from "@/app/(agency)/today/page";
import { TrackingForm, type TrackingDraft } from "@/components/company/tracking-form";
import { LiveNumbers } from "@/components/home/live-numbers";
import { messagesByLocale } from "@/i18n/messages";
import { applyDeltas, pinGuard, sortGuards } from "@/lib/live";

const apiMock = vi.fn();
const refreshMock = vi.fn(async () => true);
vi.mock("@/lib/api", () => ({
  API_URL: "http://api.test",
  api: (...args: unknown[]) => apiMock(...args),
  refreshSession: () => refreshMock(),
  errorText: (_e: unknown, fallback: string) => fallback,
}));
vi.mock("@/lib/session", () => ({
  useSession: () => ({
    session: { company: { timezone: "Africa/Freetown" } },
    can: () => true,
  }),
}));
// The real map needs WebGL; this stand-in shows what the map is given (one button per pin).
vi.mock("@/components/live/live-map-view", () => ({
  LiveMapView: ({
    guards,
    onSelect,
  }: {
    guards: { guardId: string; guardName: string; status: string; position: unknown }[];
    onSelect: (id: string) => void;
  }) => (
    <div data-testid="map">
      {guards
        .filter((g) => g.position)
        .map((g) => (
          <button
            key={g.guardId}
            type="button"
            data-testid="pin"
            data-status={g.status}
            onClick={() => onSelect(g.guardId)}
          >
            pin {g.guardName}
          </button>
        ))}
    </div>
  ),
}));

type Handler = (...args: unknown[]) => void;
const sock = {
  handlers: new Map<string, Handler[]>(),
  active: true,
  on(ev: string, fn: Handler) {
    this.handlers.set(ev, [...(this.handlers.get(ev) ?? []), fn]);
    return this;
  },
  connect: vi.fn(),
  disconnect: vi.fn(),
  removeAllListeners: vi.fn(),
};
const fire = (ev: string, ...args: unknown[]) =>
  act(() => {
    for (const fn of sock.handlers.get(ev) ?? []) fn(...args);
  });
vi.mock("socket.io-client", () => ({ io: vi.fn(() => sock) }));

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

const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const SITE: [number, number] = [-13.2317, 8.4657];

function guard(over: Partial<LiveGuard> = {}): LiveGuard {
  const now = Date.now();
  return {
    guardId: "g1",
    guardName: "Abu Kamara",
    assignmentId: "a1",
    siteId: "s1",
    siteName: "Wharf Gate",
    clientId: null,
    startAt: iso(now - 60 * MIN),
    endAt: iso(now + 7 * 60 * MIN),
    clockedInAt: iso(now - 58 * MIN),
    clockedOutAt: null,
    position: {
      lat: SITE[1],
      lon: SITE[0],
      accuracyM: 10,
      at: iso(now - MIN),
      battery: 80,
      speed: null,
    },
    zone: "inside",
    tracking: "ok",
    sosAt: null,
    accuracyThresholdM: 100,
    ...over,
  };
}

const snapshot = (): LiveSnapshot => ({
  serverTime: new Date().toISOString(),
  sites: [{ id: "s1", name: "Wharf Gate", clientId: null, center: SITE }],
  guards: [
    guard(),
    // Not clocked in, 20 minutes after the start: red "late".
    guard({
      guardId: "g2",
      guardName: "Mariama Jalloh",
      assignmentId: "a2",
      clockedInAt: null,
      position: null,
      zone: null,
      tracking: null,
      startAt: iso(Date.now() - 20 * MIN),
    }),
    // Starts in 15 minutes: amber "starting soon".
    guard({
      guardId: "g3",
      guardName: "Sorie Conteh",
      assignmentId: "a3",
      clockedInAt: null,
      position: null,
      zone: null,
      tracking: null,
      startAt: iso(Date.now() + 15 * MIN),
    }),
  ],
});

beforeEach(() => {
  apiMock.mockReset();
  refreshMock.mockClear();
  sock.handlers.clear();
  sock.connect.mockClear();
  sock.active = true;
});
afterEach(cleanup);

describe("live map rules (pure)", () => {
  it("applies pushed changes; unknown shifts ask for a re-read; clock-out leaves the map", () => {
    const start = new Map([["g1", guard()]]);
    const moved = applyDeltas(start, [
      {
        guardId: "g1",
        assignmentId: "a1",
        siteId: "s1",
        zone: "left",
        position: {
          lat: 8.47,
          lon: -13.22,
          accuracyM: 9,
          at: iso(Date.now()),
          battery: 70,
          speed: null,
        },
      },
    ]);
    expect(moved.unknown).toBe(false);
    expect(moved.guards.get("g1")).toMatchObject({ zone: "left", position: { lat: 8.47 } });
    expect(start.get("g1")!.zone).toBe("inside"); // the old map is not changed
    expect(pinGuard(moved.guards.get("g1")!, new Date())).toMatchObject({
      status: "danger",
      reason: "left_site",
    });

    const other = applyDeltas(start, [
      { guardId: "g9", assignmentId: "a9", siteId: "s1", clockedInAt: iso(Date.now()) },
    ]);
    expect(other.unknown).toBe(true);
    const gone = applyDeltas(start, [
      { guardId: "g1", assignmentId: "a1", siteId: "s1", clockedOutAt: iso(Date.now()) },
    ]);
    expect(gone.guards.has("g1")).toBe(false);
  });

  it("sorts problems first, then needs-a-look, fine, not started", () => {
    const now = new Date();
    const sorted = sortGuards(snapshot().guards.map((g) => pinGuard(g, now)));
    expect(sorted.map((g) => [g.guardName, g.status, g.reason])).toEqual([
      ["Mariama Jalloh", "danger", "late"],
      ["Sorie Conteh", "warn", "starting"],
      ["Abu Kamara", "ok", "on_site"],
    ]);
  });
});

describe("Live Map page (spec §12.2, §15)", () => {
  it("lists everyone in words, updates live, raises an alert banner and shows a guard's day", async () => {
    let snaps = 0;
    routes({
      "GET /v1/live/snapshot": () => {
        snaps++;
        return snapshot();
      },
      "GET /v1/live/route/a1": () => ({
        assignmentId: "a1",
        points: [
          { lat: SITE[1], lon: SITE[0], at: iso(Date.now() - 50 * MIN), accuracyM: 10 },
          { lat: SITE[1], lon: SITE[0], at: iso(Date.now() - 40 * MIN), accuracyM: 10 },
        ],
        events: [
          { type: "CLOCK_IN", at: iso(Date.now() - 58 * MIN) },
          { type: "ZONE_EXIT", at: iso(Date.now() - 30 * MIN) },
          { type: "PATROL", at: iso(Date.now() - 20 * MIN) },
        ],
      }),
    });
    render(wrap(<LiveMapPage />));
    const rows = await screen.findAllByTestId("live-guard");
    expect(rows.map((r) => r.getAttribute("data-status"))).toEqual(["danger", "warn", "ok"]);
    expect(within(rows[0]!).getByText("Late")).toBeTruthy();
    expect(within(rows[1]!).getByText("Starting soon")).toBeTruthy();
    expect(within(rows[2]!).getByText("On site")).toBeTruthy();
    // Only guards with a position are pins; colour + legend count agree.
    expect(screen.getAllByTestId("pin").map((p) => p.getAttribute("data-status"))).toEqual(["ok"]);
    expect(screen.getByText("Problem · 1")).toBeTruthy();

    expect(screen.getByText("Connecting…")).toBeTruthy();
    await fire("connect");
    expect(screen.getByText("Live")).toBeTruthy();

    await fire("live:guards", [{ guardId: "g1", assignmentId: "a1", siteId: "s1", zone: "left" }]);
    await waitFor(() =>
      expect(screen.getAllByTestId("pin")[0]!.getAttribute("data-status")).toBe("danger"),
    );
    expect(screen.getAllByText("Left the site").length).toBeGreaterThan(0);

    await fire("live:alert", {
      alertId: "al1",
      kind: "left_site",
      priority: "high",
      siteId: "s1",
      guardId: "g1",
      assignmentId: "a1",
      at: iso(Date.now()),
      resolved: false,
    });
    expect(screen.getByTestId("live-alert").textContent).toContain("Abu Kamara left Wharf Gate");
    await fire("live:alert", {
      alertId: "al1",
      kind: "left_site",
      priority: "high",
      siteId: "s1",
      guardId: "g1",
      assignmentId: "a1",
      at: iso(Date.now()),
      resolved: true,
    });
    expect(screen.queryByTestId("live-alert")).toBeNull(); // came back: banner goes

    fireEvent.click(screen.getByText("pin Abu Kamara"));
    const detail = await screen.findByTestId("live-detail");
    await waitFor(() => expect(within(detail).getByText("Clocked in")).toBeTruthy());
    expect(within(detail).getByText("Patrol")).toBeTruthy();
    expect(within(detail).getByText("Route from 2 points")).toBeTruthy();

    // Filters: only problems; search by name.
    fireEvent.click(screen.getByText(/^Problem · /));
    expect(screen.getAllByTestId("live-guard")).toHaveLength(2);
    fireEvent.change(screen.getByLabelText("Find a guard"), { target: { value: "mari" } });
    expect(screen.getAllByTestId("live-guard")).toHaveLength(1);

    // A clock-in we do not know yet: the snapshot is read again (once, shortly after).
    expect(snaps).toBe(1);
    await fire("live:guards", [
      { guardId: "g7", assignmentId: "a7", siteId: "s1", clockedInAt: iso(Date.now()) },
    ]);
    await waitFor(() => expect(snaps).toBe(2), { timeout: 3500 });
  });

  it("reconnects after the server closes an expired sign-in, and re-reads what was missed", async () => {
    let snaps = 0;
    routes({
      "GET /v1/live/snapshot": () => {
        snaps++;
        return snapshot();
      },
    });
    render(wrap(<LiveMapPage />));
    await screen.findAllByTestId("live-guard");
    await fire("connect");
    await fire("disconnect", "io server disconnect");
    expect(screen.getByText("Reconnecting…")).toBeTruthy();
    await waitFor(() => expect(sock.connect).toHaveBeenCalled());
    expect(refreshMock).toHaveBeenCalledTimes(1);
    await fire("connect");
    expect(screen.getByText("Live")).toBeTruthy();
    await waitFor(() => expect(snaps).toBe(2));
  });

  it("a person without live map access is told, not retried for ever", async () => {
    routes({ "GET /v1/live/snapshot": () => snapshot() });
    render(wrap(<LiveMapPage />));
    await screen.findAllByTestId("live-guard");
    sock.active = false;
    await fire("connect_error", new Error("FORBIDDEN"));
    expect(screen.getByText("Not connected — sign in again")).toBeTruthy();
    expect(refreshMock).not.toHaveBeenCalled();
  });
});

describe("Today page", () => {
  const row = (over: Record<string, unknown> = {}) => ({
    assignmentId: "a1",
    guardId: "g1",
    guardName: "Abu Kamara",
    siteId: "s1",
    siteName: "Wharf Gate",
    postName: "Main gate",
    startAt: "2026-12-06T06:00:00.000Z",
    endAt: "2026-12-06T14:00:00.000Z",
    assignmentStatus: "on_duty",
    clockedInAt: "2026-12-06T06:04:00.000Z",
    clockedOutAt: null,
    lateMinutes: 4,
    zone: "left",
    tracking: "ok",
    lastSeenAt: "2026-12-06T09:10:00.000Z",
    battery: 12,
    status: "danger",
    reason: "left_site",
    patrol: { done: 5, expected: 6, percent: 83 },
    ...over,
  });

  it("shows each shift in words, problems first, and filters by status", async () => {
    const calls: string[] = [];
    routes({
      "GET /v1/sites": () => [{ id: "s1", name: "Wharf Gate" }],
      "GET /v1/today": (path): TodayData => {
        calls.push(path);
        return {
          day: "2026-12-06",
          total: 2,
          pageSize: 50,
          counts: { danger: 1, warn: 0, ok: 0, idle: 1 },
          items: [
            row(),
            row({
              assignmentId: "a2",
              guardName: "Fatu Bangura",
              assignmentStatus: "on_leave",
              status: "idle",
              reason: "off_duty",
              clockedInAt: null,
              lateMinutes: null,
              battery: null,
              patrol: null,
            }),
          ] as TodayData["items"],
        };
      },
    });
    render(wrap(<TodayPage />));
    const rows = await screen.findAllByTestId("today-row");
    expect(within(rows[0]!).getByText("Left the site")).toBeTruthy();
    expect(within(rows[0]!).getByText("4 min late")).toBeTruthy();
    expect(within(rows[0]!).getByText("5/6")).toBeTruthy();
    expect(within(rows[1]!).getByText("On leave")).toBeTruthy();
    expect(screen.getByText("Problem · 1")).toBeTruthy();
    fireEvent.click(screen.getByText("Problem · 1"));
    await waitFor(() => expect(calls.at(-1)).toContain("status=danger"));
  });
});

describe("Home numbers", () => {
  it("shows the live summary", async () => {
    routes({
      "GET /v1/live/summary": () => ({
        serverTime: new Date().toISOString(),
        onDuty: 42,
        late: 3,
        leftSite: 2,
        trackingLost: 1,
        expectedToday: 50,
        patrolPercent: 91,
        openAlerts: 4,
      }),
    });
    render(wrap(<LiveNumbers />));
    const box = screen.getByTestId("live-numbers");
    await waitFor(() => expect(within(box).getByText("42")).toBeTruthy());
    expect(within(box).getByText("of 50 today")).toBeTruthy();
    expect(within(box).getByText("91%")).toBeTruthy();
    expect(within(box).getByText("Phone not heard: 1")).toBeTruthy();
  });
});

describe("tracking settings", () => {
  it("presence checks are off until turned on; upload choices are whole minutes", () => {
    let value: TrackingDraft = {
      enabled: true,
      uploadEverySeconds: 120,
      trackingLostMinutes: 10,
      warnGuardOutside: true,
      presenceChecks: { enabled: false, perShift: 2, answerMinutes: 3 },
    };
    const onChange = (v: TrackingDraft) => {
      value = v;
      view.rerender(wrap(<TrackingForm value={value} onChange={onChange} />));
    };
    const view = render(wrap(<TrackingForm value={value} onChange={onChange} />));
    expect(screen.queryByText("Checks per shift")).toBeNull();
    fireEvent.click(screen.getByLabelText("Ask for random presence checks"));
    expect(value.presenceChecks.enabled).toBe(true);
    expect(screen.getByText("Checks per shift")).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "5 min" }));
    expect(value.uploadEverySeconds).toBe(300);
  });
});
