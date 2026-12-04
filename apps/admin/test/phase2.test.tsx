import { defaultTenantSettings } from "@guardops/shared";
import { fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";
import { PatrolOverrideForm } from "@/components/sites/patrol-override";
import { dailyWagePreview, WagePreview } from "@/components/staff/wage-preview";
import { messagesByLocale } from "@/i18n/messages";
import { showMoney } from "@/lib/money";

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="en" messages={messagesByLocale.en}>
    {ui}
  </NextIntlClientProvider>
);

const pay = defaultTenantSettings().pay;
const nov2026 = new Date(2026, 10, 15);

describe("daily wage preview (salary box)", () => {
  it("divides by the company's fixed days with exact integer maths", () => {
    const r = dailyWagePreview(
      "3,000",
      { ...pay, dailyRateMethod: "FIXED_DAYS", fixedDays: 26 },
      "SLE",
      nov2026,
    );
    expect(r).toMatchObject({
      ok: true,
      daily: 11538n,
      divisor: 26,
      estimate: false,
      salary: 300000n,
    });
  });

  it("uses the days in the month for calendar days", () => {
    const r = dailyWagePreview(
      "3000",
      { ...pay, dailyRateMethod: "CALENDAR_DAYS" },
      "SLE",
      nov2026,
    );
    expect(r).toMatchObject({ ok: true, daily: 10000n, divisor: 30 });
  });

  it("explains a salary it can't read in plain words", () => {
    expect(dailyWagePreview("three thousand", pay, "SLE", nov2026)).toEqual({
      ok: false,
      message: "Type the amount as a number, like 3000",
    });
    expect(dailyWagePreview("", pay, "SLE", nov2026)).toBeNull();
  });

  it("shows the sum, not just the answer", () => {
    render(
      wrap(
        <WagePreview
          salaryText="2600"
          pay={{ ...pay, dailyRateMethod: "FIXED_DAYS", fixedDays: 26 }}
          currency="SLE"
          locale="en"
        />,
      ),
    );
    const text = document.body.textContent ?? "";
    expect(text).toMatch(/Daily wage this month: SLE\s?100\.00/);
    expect(text).toMatch(/÷ 26 days/);
  });
});

describe("money display", () => {
  it("formats minor units from the API without floats", () => {
    expect(showMoney("150000", "SLE", "en")).toMatch(/SLE\s?1,500\.00/);
    expect(showMoney(null, "SLE", "en")).toBe("—");
  });
});

describe("patrol settings per site/post", () => {
  const resolved = {
    settings: {
      enabled: true,
      intervalMinutes: 30,
      graceMinutes: 10,
      earlyWindowMinutes: 5,
      mode: "tick" as const,
    },
    source: { intervalMinutes: "company" as const },
  };

  it("says where the setting comes from when it isn't changed here", () => {
    render(
      wrap(<PatrolOverrideForm value={null} onChange={vi.fn()} resolved={resolved} level="site" />),
    );
    expect(screen.getByText(/Patrol every 30 min, 10 min grace/)).toBeTruthy();
    expect(screen.getByText(/from company settings/)).toBeTruthy();
  });

  it("ticking 'use different settings' starts from the inherited interval; unticking clears it", () => {
    const onChange = vi.fn();
    const { rerender } = render(
      wrap(
        <PatrolOverrideForm value={null} onChange={onChange} resolved={resolved} level="post" />,
      ),
    );
    fireEvent.click(
      screen.getByRole("checkbox", { name: /different patrol settings at this post/ }),
    );
    expect(onChange).toHaveBeenLastCalledWith({ intervalMinutes: 30 });
    rerender(
      wrap(
        <PatrolOverrideForm
          value={{ intervalMinutes: 30 }}
          onChange={onChange}
          resolved={resolved}
          level="post"
        />,
      ),
    );
    fireEvent.change(screen.getByRole("combobox", { name: /Time between patrols/ }), {
      target: { value: "20" },
    });
    expect(onChange).toHaveBeenLastCalledWith({ intervalMinutes: 20 });
    fireEvent.click(
      screen.getByRole("checkbox", { name: /different patrol settings at this post/ }),
    );
    expect(onChange).toHaveBeenLastCalledWith(null);
  });
});
