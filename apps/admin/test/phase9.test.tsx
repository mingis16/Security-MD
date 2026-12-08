import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { TenantSettings } from "@guardops/shared";
import { CreditCard } from "lucide-react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import BillingSettingsPage from "@/app/(agency)/settings/billing/page";
import SettingsPage from "@/app/(agency)/settings/page";
import CompanyBillingPage from "@/app/(platform)/platform/(console)/companies/[id]/page";
import PlatformInvoicesPage from "@/app/(platform)/platform/(console)/invoices/page";
import PlatformCompaniesPage from "@/app/(platform)/platform/(console)/page";
import PlatformPlansPage from "@/app/(platform)/platform/(console)/plans/page";
import SupportViewPage from "@/app/support-view/page";
import { AccountBanners } from "@/components/shell/account-banners";
import { EmptyState } from "@/components/ui/empty-state";
import { messagesByLocale } from "@/i18n/messages";

const apiMock = vi.fn();
vi.mock("@/lib/api", () => ({
  api: (...args: unknown[]) => apiMock(...args),
  downloadFile: vi.fn(async () => undefined),
  errorText: (_e: unknown, fallback: string) => fallback,
  ApiError: class extends Error {
    status = 400;
    fieldErrors: Record<string, string> = {};
  },
}));

let perms: string[] = [];
let company: Record<string, unknown> = {};
let impersonation: Record<string, unknown> | null = null;
const settings = TenantSettings.parse({});
vi.mock("@/lib/session", () => ({
  useSession: () => ({
    session: {
      user: { role: "OWNER", fullName: "Test Owner" },
      company: {
        name: "Demo Guards",
        timezone: "Africa/Freetown",
        currency: "SLE",
        locale: "en-SL",
        settings,
        ...company,
      },
      impersonation,
    },
    can: (p: string) => perms.includes(p),
    reload: async () => undefined,
  }),
}));
vi.mock("@/components/platform/platform-frame", () => ({
  usePlatform: () => ({
    me: { user: { id: "p1", fullName: "Founder", role: "SUPER_ADMIN" }, permissions: perms },
    can: (p: string) => perms.includes(p),
  }),
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/platform",
  useParams: () => ({ id: "t1" }),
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
const calls = (method: string, path: string) =>
  apiMock.mock.calls.filter(
    ([p, init]) => p === path && ((init as Init | undefined)?.method ?? "GET") === method,
  );

const FEATURES = {
  clientPortal: true,
  whatsapp: true,
  sms: true,
  patrolPhotoNotes: true,
  patrolVoiceNotes: false,
  faceMatch: false,
};
const LIMITS = { maxGuards: 500, messageQuotaMonthly: 1000, photoRetentionDaysMax: 90 };
const PLAN = {
  code: "standard",
  name: "Standard",
  isTrial: false,
  features: FEATURES,
  limits: LIMITS,
};

const invoice = (o: Record<string, unknown> = {}) => ({
  id: "inv1",
  tenantId: "t1",
  number: "INV-2026-000001",
  period: "2026-11",
  year: 2026,
  month: 11,
  status: "issued",
  currency: "SLE",
  planCode: "standard",
  lines: [
    {
      kind: "guards",
      description: "Standard plan: average 10.00 active guards a day",
      quantityHundredths: 1000,
      unitMinor: "5000",
      amountMinor: "50000",
    },
  ],
  totalMinor: "50000",
  paidMinor: "0",
  activeGuardDays: 300,
  problem: null,
  problemText: null,
  issuedAt: "2026-12-01T09:00:00.000Z",
  dueAt: "2026-12-15T09:00:00.000Z",
  paidAt: null,
  voidedAt: null,
  voidReason: null,
  companyName: "Demo Guards",
  ...o,
});

beforeEach(() => {
  apiMock.mockReset();
  perms = [];
  company = { status: "active", suspendedFor: null, billing: undefined };
  impersonation = null;
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Account banners (Phase 9)", () => {
  it("warns when a payment is late, with the pause date and a link to billing", () => {
    perms = ["billing.read"];
    company = {
      status: "past_due",
      billing: {
        status: "past_due",
        suspendedFor: null,
        plan: PLAN,
        trialEndsAt: null,
        owed: {
          reason: "invoice_overdue",
          since: "2026-12-15T09:00:00Z",
          pauseOn: "2026-12-22T09:00:00Z",
        },
      },
    };
    render(wrap(<AccountBanners />));
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toMatch(/payment is overdue.*Dec 22, 2026.*guards keep working/i);
    expect(within(alert).getByRole("link", { name: "See Plan & billing" })).toHaveProperty(
      "href",
      expect.stringContaining("/settings/billing"),
    );
  });

  it("explains an unpaid pause differently from a manual one", () => {
    company = { status: "suspended", suspendedFor: "nonpayment" };
    const { unmount } = render(wrap(<AccountBanners />));
    expect(screen.getByRole("alert").textContent).toMatch(
      /payment is overdue.*Guards keep working/,
    );
    unmount();
    company = { status: "suspended", suspendedFor: "manual" };
    render(wrap(<AccountBanners />));
    expect(screen.getByRole("alert").textContent).toMatch(/Guards can't sign in/);
  });

  it("shows who is looking in a support view, and End closes it", async () => {
    impersonation = {
      sessionId: "s1",
      byName: "Founder",
      reason: "Owner asked about an invoice",
      expiresAt: "2026-12-08T12:30:00Z",
    };
    const assign = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, assign });
    routes({ "POST /v1/auth/support-view/end": () => ({ ended: true }) });
    render(wrap(<AccountBanners />));
    expect(screen.getByRole("status").textContent).toMatch(
      /GuardOps support \(Founder\) is viewing your account, read-only.*Owner asked about an invoice/,
    );
    fireEvent.click(screen.getByRole("button", { name: "End" }));
    await waitFor(() => expect(calls("POST", "/v1/auth/support-view/end")).toHaveLength(1));
    await waitFor(() => expect(assign).toHaveBeenCalledWith("/login"));
  });

  it("shows nothing when all is well", () => {
    company = {
      status: "active",
      billing: { status: "active", plan: PLAN, owed: null, trialEndsAt: null },
    };
    const { container } = render(wrap(<AccountBanners />));
    expect(container.textContent).toBe("");
  });
});

describe("Settings → Plan & billing (Phase 9)", () => {
  it("is listed for people who may see billing", () => {
    perms = ["billing.read"];
    render(wrap(<SettingsPage />));
    expect(screen.getByRole("link", { name: /Plan & billing/ })).toBeTruthy();
  });

  it("shows the plan, this month's average, invoices and how to pay", async () => {
    routes({
      "GET /v1/billing": () => ({
        state: { status: "active", suspendedFor: null, plan: PLAN, trialEndsAt: null, owed: null },
        currency: "SLE",
        pricePerGuardMinor: "5000",
        terms: { invoiceDueDays: 14, graceDays: 7 },
        usage: {
          month: "2026-12",
          daysMeasured: 7,
          daysInMonth: 31,
          billableGuardDays: 84,
          averageHundredths: 1200,
          latest: null,
        },
        invoices: [
          invoice({ dueAt: "2020-01-01T00:00:00Z" }),
          invoice({ id: "inv0", number: "INV-2026-000000", status: "paid", period: "2026-10" }),
        ],
        paymentInstructions: "Orange Money 076 000000",
        onlinePayment: false,
      }),
    });
    render(wrap(<BillingSettingsPage />));
    expect(await screen.findByText("Standard")).toBeTruthy();
    expect(screen.getByText(/SLE\s?50\.00 per active guard a month/)).toBeTruthy();
    expect(screen.getByText("12.00")).toBeTruthy();
    expect(screen.getByText(/7 of 31 days counted/)).toBeTruthy();
    expect(screen.getByText("Overdue")).toBeTruthy();
    expect(screen.getByText("Paid")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "PDF" })).toHaveLength(2);
    expect(screen.getByText("Orange Money 076 000000")).toBeTruthy();
    expect(screen.getByText(/Online payment is not available yet/)).toBeTruthy();
    // Features not in the plan say so (not colour alone).
    expect(screen.getByText(/Patrol voice notes/).textContent).toMatch(/not in your plan/);
  });
});

describe("Platform console (Phase 9)", () => {
  it("lists companies with plan, an unpaid pause and a link to billing", async () => {
    perms = ["platform.tenants.write"];
    routes({
      "GET /v1/platform/tenants": () => ({
        items: [
          {
            id: "t1",
            name: "Demo Guards",
            slug: "demo",
            status: "suspended",
            suspendedFor: "nonpayment",
            planCode: "standard",
            country: "SL",
            staff: 3,
            guards: 40,
            activeGuards: 31,
            createdAt: "2026-01-01T00:00:00Z",
            lastActivityAt: null,
            onboardingCompletedAt: null,
            messageQuotaMonthly: 1000,
          },
        ],
      }),
    });
    render(wrap(<PlatformCompaniesPage />));
    const link = await screen.findByRole("link", { name: /Demo Guards/ });
    expect(link.getAttribute("href")).toBe("/platform/companies/t1");
    expect(screen.getByText("Paused (unpaid)")).toBeTruthy();
    expect(screen.getByText("31")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Reactivate/ })).toBeTruthy();
  });

  const detail = () => ({
    company: {
      id: "t1",
      name: "Demo Guards",
      status: "trial",
      suspendedFor: null,
      statusReason: null,
      currency: "SLE",
      timezone: "Africa/Freetown",
      trialEndsAt: "2026-12-20T00:00:00Z",
      planCode: "trial",
      overrides: { features: {}, limits: {} },
      invoiceDueDays: 14,
      graceDays: 7,
      messageQuotaMonthly: 200,
    },
    plan: { ...PLAN, code: "trial", name: "Trial", isTrial: true },
    planPrice: null,
    usage: {
      thisMonth: { days: [], billableGuardDays: 0, daysInMonth: 31, averageHundredths: 0 },
      lastMonth: { days: [], billableGuardDays: 0, daysInMonth: 30, averageHundredths: 0 },
    },
    invoices: [],
    payments: [],
    statusHistory: [],
    supportSessions: [],
  });
  const plans = () => [
    {
      ...PLAN,
      code: "trial",
      name: "Trial",
      isTrial: true,
      prices: {},
      description: "",
      archivedAt: null,
    },
    { ...PLAN, prices: { SLE: "5000" }, description: "", archivedAt: null },
  ];

  it("moves a company from the trial to a paid plan (reason required)", async () => {
    perms = ["platform.billing.read", "platform.billing.write"];
    vi.spyOn(window, "prompt").mockReturnValue("Signed the contract");
    routes({
      "GET /v1/platform/tenants/:id/billing": detail,
      "GET /v1/platform/plans": plans,
      "POST /v1/platform/tenants/:id/plan": () => ({ planCode: "standard" }),
    });
    render(wrap(<CompanyBillingPage />));
    const select = await screen.findByLabelText("Move to plan");
    fireEvent.change(select, { target: { value: "standard" } });
    fireEvent.click(screen.getByRole("button", { name: "Move" }));
    await waitFor(() =>
      expect(calls("POST", "/v1/platform/tenants/t1/plan")[0]![1]).toEqual({
        method: "POST",
        body: { planCode: "standard", reason: "Signed the contract" },
      }),
    );
  });

  it("saves a guard-limit exception for one company", async () => {
    perms = ["platform.billing.read", "platform.billing.write"];
    vi.spyOn(window, "prompt").mockReturnValue("Bigger customer");
    routes({
      "GET /v1/platform/tenants/:id/billing": detail,
      "GET /v1/platform/plans": plans,
      "POST /v1/platform/tenants/:id/plan-overrides": () => ({}),
    });
    render(wrap(<CompanyBillingPage />));
    fireEvent.change(await screen.findByLabelText(/Guard limit \(0 = no limit\)/), {
      target: { value: "800" },
    });
    fireEvent.change(screen.getByLabelText("Client portal"), { target: { value: "off" } });
    fireEvent.click(screen.getByRole("button", { name: "Save exceptions" }));
    await waitFor(() =>
      expect(calls("POST", "/v1/platform/tenants/t1/plan-overrides")[0]![1]).toEqual({
        method: "POST",
        body: {
          overrides: { features: { clientPortal: false }, limits: { maxGuards: 800 } },
          reason: "Bigger customer",
        },
      }),
    );
  });

  it("issues a draft and records a mobile-money payment from the invoices page", async () => {
    perms = ["platform.billing.read", "platform.billing.write"];
    vi.spyOn(window, "confirm").mockReturnValue(true);
    let current = invoice({ status: "draft", number: null, dueAt: null, issuedAt: null });
    routes({
      "GET /v1/platform/invoices": () => [current],
      "POST /v1/platform/invoices/:id/issue": () => {
        current = invoice();
        return current;
      },
      "POST /v1/platform/invoices/:id/payments": (_p, body) => {
        current = invoice({ status: "paid", paidMinor: "50000" });
        return { invoice: current, body };
      },
    });
    render(wrap(<PlatformInvoicesPage />));
    fireEvent.click(await screen.findByRole("tab", { name: "All" }));
    fireEvent.click(await screen.findByRole("button", { name: "Draft" }));
    fireEvent.click(await screen.findByRole("button", { name: "Send invoice" }));
    await waitFor(() => expect(calls("POST", "/v1/platform/invoices/inv1/issue")).toHaveLength(1));
    // The list reloads with the invoice still open, now sent: record the payment.
    expect(await screen.findByRole("button", { name: "INV-2026-000001" })).toBeTruthy();
    fireEvent.change(await screen.findByLabelText("Reference"), { target: { value: "OM-998877" } });
    expect((screen.getByLabelText("Amount (SLE)") as HTMLInputElement).value).toBe("500.00");
    fireEvent.click(screen.getByRole("button", { name: "Record payment" }));
    await waitFor(() =>
      expect(calls("POST", "/v1/platform/invoices/inv1/payments")[0]![1]).toMatchObject({
        body: { amount: "500.00", method: "mobile_money", reference: "OM-998877" },
      }),
    );
  });

  it("creates a plan with a price typed in major units (stored as minor units)", async () => {
    perms = ["platform.billing.read", "platform.billing.write"];
    routes({
      "GET /v1/platform/plans": plans,
      "POST /v1/platform/plans": () => ({}),
    });
    render(wrap(<PlatformPlansPage />));
    fireEvent.click(await screen.findByRole("button", { name: "New plan" }));
    fireEvent.change(screen.getByLabelText(/^Code/), { target: { value: "gold" } });
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Gold" } });
    fireEvent.change(screen.getByLabelText("Price per active guard a month"), {
      target: { value: "75.50" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(calls("POST", "/v1/platform/plans")[0]![1]).toMatchObject({
        body: { code: "gold", name: "Gold", prices: { SLE: "7550" } },
      }),
    );
  });
});

describe("Support view page (Phase 9)", () => {
  it("swaps the one-time code from the link for a session and clears it from the address bar", async () => {
    window.history.replaceState(null, "", "/support-view#t1.s1.secret-code-123456789");
    const replace = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, replace });
    routes({ "POST /v1/auth/support-view": () => ({ ok: true }) });
    render(wrap(<SupportViewPage />));
    await waitFor(() =>
      expect(calls("POST", "/v1/auth/support-view")[0]![1]).toEqual({
        method: "POST",
        body: { code: "t1.s1.secret-code-123456789" },
      }),
    );
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/home"));
  });
});

describe("EmptyState", () => {
  it("has no button when there is nothing to add", () => {
    render(wrap(<EmptyState icon={CreditCard} title="No invoices yet" body="They appear here." />));
    expect(screen.queryByRole("button")).toBeNull();
  });
});
