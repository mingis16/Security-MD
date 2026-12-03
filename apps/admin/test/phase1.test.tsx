import { defaultTenantSettings } from "@guardops/shared";
import { fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it, vi } from "vitest";
import { dailyWageExample, StrictnessForm } from "@/components/company/company-forms";
import { FormError } from "@/components/ui/form-error";
import { ApiError } from "@/lib/api";
import { messagesByLocale } from "@/i18n/messages";

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="en" messages={messagesByLocale.en}>
    {ui}
  </NextIntlClientProvider>
);

describe("pay rules preview", () => {
  it("shows the daily wage for a 3,000 salary with exact integer maths", () => {
    const pay = defaultTenantSettings().pay;
    expect(dailyWageExample(pay, "SLE", "en")?.daily).toMatch(/SLE\s?100\.00/);
    expect(dailyWageExample({ ...pay, fixedDays: 26 }, "SLE", "en")?.daily).toMatch(
      /SLE\s?115\.38/,
    );
  });
});

describe("API errors", () => {
  it("maps plain-words field errors by path", () => {
    const err = new ApiError(400, {
      type: "x",
      title: "Some information is missing or wrong",
      status: 400,
      code: "VALIDATION_FAILED",
      errors: [
        {
          path: "name",
          messageKey: "errors.field.tooShort",
          message: "This is too short or too small",
        },
      ],
    });
    expect(err.fieldErrors).toEqual({ name: "This is too short or too small" });
    expect(err.message).toBe("Some information is missing or wrong");
  });

  it("form errors are announced with an icon, never colour alone", () => {
    const { container } = render(<FormError message="The email or password is wrong" />);
    expect(screen.getByRole("alert").textContent).toContain("The email or password is wrong");
    expect(container.querySelector("svg")).not.toBeNull();
  });
});

describe("wizard choice cards", () => {
  it("strictness shows three options with Standard recommended", () => {
    const onChange = vi.fn();
    render(wrap(<StrictnessForm value="standard" onChange={onChange} />));
    const radios = screen.getAllByRole("radio");
    expect(radios).toHaveLength(3);
    expect(radios[0]!.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText("Recommended")).toBeTruthy();
    fireEvent.click(radios[1]!);
    expect(onChange).toHaveBeenCalledWith("strict");
  });
});
