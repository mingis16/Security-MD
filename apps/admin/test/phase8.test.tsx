import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { TenantSettings } from "@guardops/shared";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ClientPortalPage from "@/app/(client)/portal/page";
import PayPage from "@/app/(agency)/pay/page";
import ReportsPage from "@/app/(agency)/reports/page";
import SettingsPage from "@/app/(agency)/settings/page";
import HolidaysPage from "@/app/(agency)/settings/holidays/page";
import PortalSettingsPage from "@/app/(agency)/settings/portal/page";
import { messagesByLocale } from "@/i18n/messages";

const apiMock = vi.fn();
const downloadMock = vi.fn(async () => undefined);
vi.mock("@/lib/api", () => ({
  api: (...args: unknown[]) => apiMock(...args),
  downloadFile: (...args: unknown[]) => downloadMock(...(args as [])),
  errorText: (_e: unknown, fallback: string) => fallback,
  ApiError: class extends Error {
    fieldErrors: Record<string, string> = {};
  },
}));
let perms: string[] = [];
let role = "OWNER";
const settings = TenantSettings.parse({});
vi.mock("@/lib/session", () => ({
  useSession: () => ({
    session: {
      user: { role, fullName: "Test User" },
      company: {
        name: "Demo Guards",
        timezone: "Africa/Freetown",
        currency: "SLE",
        locale: "en-SL",
        settings,
        status: "active",
      },
    },
    can: (p: string) => perms.includes(p),
    reload: async () => undefined,
  }),
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/pay",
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
type Handler = (path: string, body?: unknown) => unknown;
/** Routes by "METHOD /path" with `:id`-style segments matching anything. */
function routes(table: Record<string, Handler>) {
  const compiled = Object.entries(table).map(([k, h]) => {
    const [m, p] = k.split(" ") as [string, string];
    return { m, re: new RegExp(`^${p.replace(/:[a-z]+/g, "[^/]+")}$`), h };
  });
  apiMock.mockImplementation(async (path: string, init?: Init) => {
    const method = init?.method ?? "GET";
    const bare = path.split("?")[0]!;
    const hit = compiled.find((c) => c.m === method && c.re.test(bare));
    if (!hit) throw new Error(`unexpected ${method} ${bare}`);
    return hit.h(path, init?.body);
  });
}

beforeEach(() => {
  apiMock.mockReset();
  downloadMock.mockClear();
  perms = [];
  role = "OWNER";
});
afterEach(cleanup);

const payList = (status: "open" | "locked") => ({
  period: "2026-12",
  status,
  currency: "SLE",
  closableFrom: "2026-12-28",
  closable: true,
  queued: 0,
  totals: { staff: 2, netMinor: "500000", grossMinor: "560000", takenOffMinor: "60000" },
  rows: [
    {
      userId: "g1",
      fullName: "Abu Kamara",
      badgeNumber: "G-001",
      site: "Wharf Gate",
      payslipId: null,
      ok: true,
      problem: null,
      netMinor: "290000",
      grossMinor: "300000",
      takenOffMinor: "10000",
      daysWorked: 20,
      absentDays: 1,
      lateMinutes: 15,
      pendingShifts: 0,
      capped: false,
      warn: false,
      estimate: true,
    },
    {
      userId: "g2",
      fullName: "Fatmata Sesay",
      badgeNumber: "G-002",
      site: null,
      payslipId: null,
      ok: false,
      problem: "no_salary",
      netMinor: null,
      grossMinor: null,
      takenOffMinor: null,
      daysWorked: null,
      absentDays: null,
      lateMinutes: null,
      pendingShifts: null,
      capped: null,
      warn: null,
      estimate: null,
    },
  ],
});

describe("Pay page (Phase 8)", () => {
  it("lists guards with totals and, once closed, downloads the payout sheet", async () => {
    perms = ["pay.read", "pay.export"];
    routes({
      "GET /v1/pay/periods/:p": () => payList("locked"),
      "GET /v1/pay/questions": () => [],
    });
    render(wrap(<PayPage />));
    const rows = await screen.findAllByTestId("pay-row");
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByText("Abu Kamara")).toBeTruthy();
    expect(within(rows[0]!).getByText("Estimate")).toBeTruthy();
    expect(within(rows[1]!).getByText("Needs a salary")).toBeTruthy();
    // Read-only payroll staff can't close the month.
    expect(screen.queryByRole("button", { name: /Close month/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Payout sheet (CSV)" }));
    await waitFor(() => expect(downloadMock).toHaveBeenCalled());
    expect(String((downloadMock.mock.calls[0] as unknown[])[0])).toMatch(
      /\/export\?kind=payout&format=csv$/,
    );
  });

  it("closes the month only after the totals are confirmed", async () => {
    perms = ["pay.read", "pay.write"];
    let status: "open" | "locked" = "open";
    const lock = vi.fn((_body: unknown) => {
      status = "locked";
      return { payslips: 1 };
    });
    routes({
      "GET /v1/pay/periods/:p/preview": () => ({
        period: "2026-12",
        status: "open",
        closableFrom: "2026-12-28",
        closable: true,
        totals: { staff: 2, paid: 1, problems: 1, netMinor: "290000", pendingShifts: 0 },
        reconciliation: { matched: 1, mismatched: [], missing: [], queued: 0 },
        problems: [{ userId: "g2", fullName: "Fatmata Sesay" }],
      }),
      "POST /v1/pay/periods/:p/lock": (_p, body) => lock(body),
      "GET /v1/pay/periods/:p": () => payList(status),
      "GET /v1/pay/questions": () => [],
    });
    render(wrap(<PayPage />));
    fireEvent.click(await screen.findByRole("button", { name: /Close month/ }));
    expect(await screen.findByText("1 match the running totals")).toBeTruthy();
    const closeNow = screen.getByRole("button", { name: /Close and make payslips/ });
    expect((closeNow as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByLabelText("I have checked the totals"));
    fireEvent.click(closeNow);
    await waitFor(() => expect(lock).toHaveBeenCalledWith({ confirm: true }));
    expect(await screen.findByText(/Month closed\. 1 payslips made\./)).toBeTruthy();
    expect(await screen.findByText("Closed")).toBeTruthy();
  });
});

describe("Reports (Phase 8)", () => {
  it("groups by site, client or guard and downloads Excel", async () => {
    const seen: string[] = [];
    routes({
      "GET /v1/reports/attendance": (path) => {
        seen.push(path);
        return {
          rows: [
            {
              key: "s1",
              name: path.includes("groupBy=guard") ? "Abu Kamara" : "Wharf Gate",
              shifts: 10,
              worked: 9,
              absent: 1,
              onLeave: 0,
              lateShifts: 2,
              lateMinutes: 25,
              hoursWorked: 108,
              patrolPercent: 92,
            },
          ],
        };
      },
    });
    render(wrap(<ReportsPage />));
    expect(await screen.findByText("Wharf Gate")).toBeTruthy();
    expect(screen.getByText("92%")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Guard" }));
    expect(await screen.findByText("Abu Kamara")).toBeTruthy();
    expect(seen.at(-1)).toMatch(/groupBy=guard/);
    fireEvent.click(screen.getByRole("button", { name: "Excel" }));
    await waitFor(() => expect(downloadMock).toHaveBeenCalled());
    expect(String((downloadMock.mock.calls[0] as unknown[])[0])).toMatch(/format=xlsx/);
  });
});

describe("Settings (Phase 8)", () => {
  it("shows Public holidays and Client portal as real pages (no more STUB card)", () => {
    perms = ["company.read"];
    render(wrap(<SettingsPage />));
    expect(screen.getByRole("link", { name: /Public holidays/ }).getAttribute("href")).toBe(
      "/settings/holidays",
    );
    expect(screen.getByRole("link", { name: /Client portal/ }).getAttribute("href")).toBe(
      "/settings/portal",
    );
    expect(document.querySelector("[data-stub]")).toBeNull();
  });

  it("adds a public holiday", async () => {
    perms = ["company.read", "company.write"];
    const year = new Date().getFullYear();
    const items: { id: string; date: string; name: string }[] = [];
    routes({
      "GET /v1/pay/holidays": () => items,
      "POST /v1/pay/holidays": (_p, body) => {
        const b = body as { date: string; name: string };
        items.push({ id: "h1", ...b });
        return items[0];
      },
    });
    render(wrap(<HolidaysPage />));
    expect(await screen.findByText("No public holidays for this year yet.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Date"), { target: { value: `${year}-04-27` } });
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Independence Day" } });
    fireEvent.click(screen.getByRole("button", { name: /Add holiday/ }));
    expect(await screen.findByText(/Independence Day/)).toBeTruthy();
    expect(screen.getAllByTestId("holiday")).toHaveLength(1);
  });

  it("switches clock-in photos off for clients and saves the payout columns", async () => {
    perms = ["company.read", "company.write"];
    let sent: { portal: { showPhotos: boolean }; payout: { amountAs: string } } | null = null;
    routes({
      "PUT /v1/company/settings": (_p, body) => {
        sent = body as never;
        return {};
      },
    });
    render(wrap(<PortalSettingsPage />));
    const photos = screen.getByTestId("show-photos") as HTMLInputElement;
    expect(photos.checked).toBe(true);
    fireEvent.click(photos);
    fireEvent.change(screen.getByLabelText("Amounts as"), { target: { value: "minor" } });
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));
    await waitFor(() => expect(sent).not.toBeNull());
    expect(sent!.portal.showPhotos).toBe(false);
    expect(sent!.payout.amountAs).toBe("minor");
  });
});

describe("Client portal (Phase 8)", () => {
  const overview = (names: boolean) => ({
    company: "Demo Guards",
    client: "Harbour Shipping",
    timezone: "Africa/Freetown",
    show: { guardNames: names, photos: true },
    sites: [{ id: "s1", name: "Wharf Gate", address: "Queen Elizabeth II Quay" }],
    onDuty: [
      {
        siteId: "s1",
        guard: names ? "Abu Kamara" : null,
        clockedInAt: "2026-12-06T06:00:00.000Z",
        until: "2026-12-06T18:00:00.000Z",
        patrols: { done: 3, expected: 6 },
        photoUrl: "https://files.example/selfie.jpg",
      },
    ],
    today: { booked: 2, absent: 0, late: 1, onDuty: 1 },
  });
  const portalRoutes = (names: boolean) =>
    routes({
      "GET /v1/portal/overview": () => overview(names),
      "GET /v1/portal/history": () => ({
        rows: [
          {
            date: "2026-12-05",
            siteId: "s1",
            site: "Wharf Gate",
            booked: 2,
            attended: 2,
            absent: 0,
            late: 0,
            patrolPercent: 100,
          },
        ],
      }),
      "GET /v1/portal/issues": () => ({
        rows: [
          {
            id: "a1",
            kind: "late",
            site: "Wharf Gate",
            at: "2026-12-06T06:20:00.000Z",
            status: "resolved",
            guard: names ? "Abu Kamara" : null,
            note: null,
          },
        ],
      }),
    });

  it("shows who is on duty with name and clock-in photo, issues and history", async () => {
    role = "CLIENT_VIEWER";
    perms = ["portal.view"];
    portalRoutes(true);
    render(wrap(<ClientPortalPage />));
    const duty = await screen.findByTestId("on-duty");
    expect(within(duty).getByText("Abu Kamara")).toBeTruthy();
    expect(within(duty).getByText("Patrols 3/6")).toBeTruthy();
    expect(duty.querySelector("img")?.getAttribute("src")).toBe("https://files.example/selfie.jpg");
    expect(await screen.findByText("Guard late")).toBeTruthy();
    expect(screen.getByText("100%")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Yesterday's report/ }));
    await waitFor(() => expect(downloadMock).toHaveBeenCalled());
    expect(String((downloadMock.mock.calls[0] as unknown[])[0])).toMatch(
      /^\/v1\/portal\/report\.pdf\?date=\d{4}-\d{2}-\d{2}$/,
    );
  });

  it("says 'Guard' when the company hides names", async () => {
    role = "CLIENT_VIEWER";
    perms = ["portal.view"];
    portalRoutes(false);
    render(wrap(<ClientPortalPage />));
    const duty = await screen.findByTestId("on-duty");
    expect(within(duty).getByText("Guard")).toBeTruthy();
    expect(screen.queryByText("Abu Kamara")).toBeNull();
  });

  it("does not load client data for agency staff", async () => {
    role = "OWNER";
    routes({});
    render(wrap(<ClientPortalPage />));
    expect(
      screen.getByText("This page is for client contacts. Your security company can invite you."),
    ).toBeTruthy();
    expect(apiMock).not.toHaveBeenCalled();
  });
});
