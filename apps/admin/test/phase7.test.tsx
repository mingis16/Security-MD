import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { TenantSettings } from "@guardops/shared";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AlertsPage from "@/app/(agency)/alerts/page";
import AlertSettingsPage from "@/app/(agency)/settings/alerts/page";
import MyNotificationsPage from "@/app/(agency)/settings/notifications/page";
import { LiveNumbers } from "@/components/home/live-numbers";
import { SetupChecklist } from "@/components/setup-checklist";
import { messagesByLocale } from "@/i18n/messages";

const apiMock = vi.fn();
vi.mock("@/lib/api", () => ({
  api: (...args: unknown[]) => apiMock(...args),
  errorText: (_e: unknown, fallback: string) => fallback,
  ApiError: class extends Error {
    fieldErrors: Record<string, string> = {};
  },
}));
let perms: string[] = [];
const settings = TenantSettings.parse({});
vi.mock("@/lib/session", () => ({
  useSession: () => ({
    session: { company: { timezone: "Africa/Freetown", settings, status: "active" } },
    can: (p: string) => perms.includes(p),
    reload: async () => undefined,
  }),
}));
let search = new URLSearchParams();
vi.mock("next/navigation", () => ({
  useSearchParams: () => search,
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/alerts",
}));
type LiveHandlers = { onAlerts?: (e: { emergency: boolean }) => void };
let live: LiveHandlers = {};
vi.mock("@/lib/live", () => ({
  useLiveSocket: (h: LiveHandlers) => {
    live = h;
  },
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

type Init = { method?: string; body?: unknown };
function routes(table: Record<string, (path: string, body?: unknown) => unknown>) {
  apiMock.mockImplementation(async (path: string, init?: Init) => {
    const key = `${init?.method ?? "GET"} ${path.split("?")[0]}`;
    const h = table[key];
    if (!h) throw new Error(`unexpected ${key}`);
    return h(path, init?.body);
  });
}

const alert = (over: Record<string, unknown> = {}) => ({
  id: "al1",
  kind: "late",
  priority: "high",
  status: "open",
  siteId: "s1",
  siteName: "Wharf Gate",
  guardId: "g1",
  guardName: "Abu Kamara",
  assignmentId: "a1",
  data: {},
  createdAt: "2026-12-06T06:10:00.000Z",
  acknowledgedAt: null,
  acknowledgedByName: null,
  resolvedAt: null,
  stepsDone: 1,
  stepsTotal: 3,
  ...over,
});

beforeEach(() => {
  apiMock.mockReset();
  perms = ["live.view", "alerts.manage", "schedule.write", "company.read", "company.write"];
  search = new URLSearchParams();
  live = {};
});
afterEach(cleanup);

describe("alerts page (spec §14)", () => {
  it("puts an open SOS first, acknowledges, shows the timeline, resolves with a note and sends a replacement", async () => {
    let list: Record<string, unknown>[] = [
      alert(),
      alert({
        id: "al2",
        kind: "sos",
        guardName: "Sorie Conteh",
        createdAt: "2026-12-06T05:00:00.000Z",
      }),
    ];
    const calls: string[] = [];
    routes({
      "GET /v1/sites": () => [{ id: "s1", name: "Wharf Gate" }],
      "GET /v1/alerts": () => list,
      "POST /v1/alerts/al2/acknowledge": () => {
        calls.push("ack al2");
        list = list.map((a) =>
          a.id === "al2" ? { ...a, status: "acknowledged", acknowledgedByName: "Ops Manager" } : a,
        );
        return { ok: true };
      },
      "GET /v1/alerts/al1": () => ({
        ...alert(),
        timeline: [
          { at: "2026-12-06T06:10:00.000Z", type: "raised" },
          { at: "2026-12-06T06:20:00.000Z", type: "step", told: 2 },
          { at: "2026-12-06T06:21:00.000Z", type: "something_new" },
        ],
        notifications: [
          {
            id: "n1",
            userName: "Site Supervisor",
            channel: "whatsapp",
            status: "delivered",
            step: 2,
            createdAt: "2026-12-06T06:20:00.000Z",
            error: null,
          },
        ],
        shift: { startAt: "2026-12-06T06:00:00.000Z", endAt: "2026-12-06T18:00:00.000Z" },
      }),
      "GET /v1/alerts/al1/replacements": () => [
        {
          guardId: "g9",
          name: "Fatmata Sesay",
          badge: "B-09",
          distanceM: 1200,
          hoursThisWeek: 24,
          warnings: [],
        },
      ],
      "POST /v1/alerts/al1/replace": (_p, body) => {
        calls.push(`replace ${(body as { guardId: string }).guardId}`);
        list = list.filter((a) => a.id !== "al1");
        return { assignmentId: "a9" };
      },
      "POST /v1/alerts/al1/resolve": (_p, body) => {
        calls.push(`resolve ${JSON.stringify(body)}`);
        return { ok: true };
      },
    });
    const changed = vi.fn();
    window.addEventListener("guardops:alerts-changed", changed);
    render(wrap(<AlertsPage />));
    let items = await screen.findAllByTestId("alert-item");
    expect(within(items[0]!).getByText("SOS")).toBeTruthy(); // emergency on top though older
    expect(within(items[1]!).getByText(/told 1 of 3 groups/)).toBeTruthy();

    fireEvent.click(within(items[0]!).getByRole("button", { name: /I'm on it/ }));
    await waitFor(() => expect(screen.getByText(/Being handled \(Ops Manager\)/)).toBeTruthy());
    expect(calls).toEqual(["ack al2"]);
    expect(changed).toHaveBeenCalled();

    items = screen.getAllByTestId("alert-item");
    const late = items.find((i) => within(i).queryByText("Late"))!;
    fireEvent.click(within(late).getByRole("button", { name: /Details/ }));
    expect(await within(late).findByText("Alert started")).toBeTruthy();
    expect(within(late).getByText(/People told · 2 people told/)).toBeTruthy();
    expect(within(late).getByText("something_new")).toBeTruthy(); // unknown types still show
    expect(within(late).getByText("Delivered")).toBeTruthy();

    fireEvent.click(within(late).getByRole("button", { name: /Send a replacement/ }));
    const pick = await within(late).findByRole("region", { name: "Send a replacement" });
    expect(within(pick).getByText(/1\.2 km away · 24 h this week/)).toBeTruthy();
    fireEvent.click(within(pick).getByRole("button", { name: /Send/ }));
    await waitFor(() => expect(calls).toContain("replace g9"));
    await waitFor(() => expect(screen.getAllByTestId("alert-item")).toHaveLength(1));
    window.removeEventListener("guardops:alerts-changed", changed);
  });

  it("resolves with a note, reads ?kind= from the link, and flashes on a live emergency", async () => {
    search = new URLSearchParams({ kind: "patrol_missed" });
    const asked: string[] = [];
    const resolved: unknown[] = [];
    routes({
      "GET /v1/sites": () => [],
      "GET /v1/alerts": (path) => {
        asked.push(path);
        return resolved.length ? [] : [alert({ kind: "patrol_missed", stepsTotal: 0 })];
      },
      "GET /v1/alerts/al1": () => ({ ...alert(), timeline: [], notifications: [], shift: null }),
      "POST /v1/alerts/al1/resolve": (_p, body) => {
        resolved.push(body);
        return { ok: true };
      },
    });
    render(wrap(<AlertsPage />));
    const item = await screen.findByTestId("alert-item");
    expect(asked[0]).toContain("kind=patrol_missed");
    expect(asked[0]).toContain("status=active");
    // Patrol alerts cannot be replaced.
    fireEvent.click(within(item).getByRole("button", { name: /Details/ }));
    await within(item).findByText("No messages sent yet.");
    expect(within(item).queryByRole("button", { name: /Send a replacement/ })).toBeNull();
    fireEvent.change(within(item).getByLabelText(/What was done/), {
      target: { value: "Guard was on a break" },
    });
    fireEvent.click(within(item).getByRole("button", { name: /Resolve/ }));
    await screen.findByText("No active alerts. All good.");
    expect(resolved).toEqual([{ note: "Guard was on a break" }]);

    live.onAlerts?.({ emergency: true });
    expect(await screen.findByText(/Emergency — someone needs help now/)).toBeTruthy();
  });

  it("people without alerts.manage only look", async () => {
    perms = ["live.view"];
    routes({
      "GET /v1/sites": () => [],
      "GET /v1/alerts": () => [alert()],
      "GET /v1/alerts/al1": () => ({ ...alert(), timeline: [], notifications: [], shift: null }),
    });
    render(wrap(<AlertsPage />));
    const item = await screen.findByTestId("alert-item");
    expect(within(item).queryByRole("button", { name: /I'm on it/ })).toBeNull();
    fireEvent.click(within(item).getByRole("button", { name: /Details/ }));
    await within(item).findByText("No messages sent yet.");
    expect(within(item).queryByRole("button", { name: /Resolve/ })).toBeNull();
  });
});

describe("alert settings", () => {
  it("shows the message allowance and saves a changed ladder step", async () => {
    let saved: { alerts: { ladders: { late: { steps: { afterMinutes: number }[] } } } } | null =
      null;
    routes({
      "GET /v1/alerts/usage": () => ({ used: 850, cap: 1000, month: "2026-12" }),
      "PUT /v1/company/settings": (_p, body) => {
        saved = body as typeof saved;
        return body;
      },
    });
    render(wrap(<AlertSettingsPage />));
    expect(await screen.findByText("WhatsApp and SMS this month: 850 of 1000")).toBeTruthy();
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("85");
    // Wellness checks are off by default (approved plan).
    expect((screen.getByLabelText(/Ask guards on duty/) as HTMLInputElement).checked).toBe(false);

    const late = screen.getByRole("heading", { name: "Late" }).closest("div.p-4, [class*='p-4']")!;
    const afterInputs = within(late as HTMLElement).getAllByLabelText("Minutes to wait");
    fireEvent.change(afterInputs[1]!, { target: { value: "15" } });
    fireEvent.click(screen.getByRole("button", { name: /^Save/ }));
    await waitFor(() => expect(saved).not.toBeNull());
    expect(saved!.alerts.ladders.late.steps[1]!.afterMinutes).toBe(15);
  });
});

describe("my alerts", () => {
  it("saves my phone, WhatsApp yes and channel order, and sends a test", async () => {
    const puts: unknown[] = [];
    const base = {
      phone: null,
      email: "ops@example.test",
      whatsappOptIn: false,
      order: ["whatsapp", "sms", "email"],
      webPush: { publicKey: null, subscriptions: 0 },
      available: { push: true, webpush: false, whatsapp: true, sms: false, email: true },
    };
    routes({
      "GET /v1/me/notifications": () => base,
      "PUT /v1/me/notifications": (_p, body) => {
        puts.push(body);
        return { ...base, ...(body as object) };
      },
      "POST /v1/me/notifications/test": () => ({ ok: true }),
    });
    render(wrap(<MyNotificationsPage />));
    fireEvent.change(await screen.findByLabelText(/My phone/), {
      target: { value: "+23276123456" },
    });
    fireEvent.click(screen.getByLabelText(/Yes, send me alerts on WhatsApp/));
    // SMS is not set up on this server: it says so.
    expect(screen.getByText("(not set up yet)")).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "Move up" })[2]!); // email above sms
    fireEvent.click(screen.getByRole("button", { name: /^Save/ }));
    await screen.findByText("Saved");
    expect(puts).toEqual([
      { phone: "+23276123456", whatsappOptIn: true, order: ["whatsapp", "email", "sms"] },
    ]);
    fireEvent.click(screen.getByRole("button", { name: /Send me a test/ }));
    await screen.findByText(/Test sent/);
    expect(screen.getByText("Browser alerts are not set up on this server yet.")).toBeTruthy();
  });
});

describe("home", () => {
  it("shows guards absent today next to late", async () => {
    routes({
      "GET /v1/live/summary": () => ({
        onDuty: 40,
        expectedToday: 50,
        late: 2,
        absent: 3,
        leftSite: 0,
        trackingLost: 0,
        patrolPercent: 90,
        openAlerts: 4,
      }),
    });
    render(wrap(<LiveNumbers />));
    const box = screen.getByTestId("live-numbers");
    await waitFor(() => expect(within(box).getByText("40")).toBeTruthy());
    const absent = within(box).getByText("Absent").closest("[data-status]")!;
    expect(absent.getAttribute("data-status")).toBe("danger");
    expect(within(absent as HTMLElement).getByText("3")).toBeTruthy();
  });

  it("setup checklist follows the company's real data and hides when all done", async () => {
    routes({
      "GET /v1/company/setup": () => ({
        sites: true,
        staff: true,
        schedule: false,
        supervisors: false,
        app: false,
      }),
    });
    render(wrap(<SetupChecklist />));
    const card = await screen.findByTestId("setup-checklist");
    expect(within(card).getByText("2 of 5 done")).toBeTruthy();
    expect(within(card).getByRole("progressbar").getAttribute("aria-valuenow")).toBe("40");

    cleanup();
    routes({
      "GET /v1/company/setup": () => ({
        sites: true,
        staff: true,
        schedule: true,
        supervisors: true,
        app: true,
      }),
    });
    render(wrap(<SetupChecklist />));
    await waitFor(() => expect(apiMock).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId("setup-checklist")).toBeNull();
  });
});
