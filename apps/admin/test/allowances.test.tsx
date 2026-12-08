import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import {
  type AllowanceDraft,
  AllowancesEditor,
  AllowancesLine,
  draftsFrom,
  draftsToInput,
} from "@/components/staff/allowances-editor";
import { messagesByLocale } from "@/i18n/messages";

/** Allowances with a salary (SPEC §11; payroll already adds them, D-087). */

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="en" messages={messagesByLocale.en} timeZone="UTC">
    {ui}
  </NextIntlClientProvider>
);

describe("allowance rows", () => {
  it("saved rows become typed amounts in the main unit", () => {
    expect(
      draftsFrom(
        [
          { kind: "transport", amountMinor: "25000" },
          { kind: "risk", label: "Bank site", amountMinor: "10050" },
          { kind: "bonus?", amountMinor: "100" },
        ],
        "USD",
      ),
    ).toEqual([
      { kind: "transport", label: "", amount: "250" },
      { kind: "risk", label: "Bank site", amount: "100.50" },
      { kind: "other", label: "", amount: "1" },
    ]);
    // A currency without cents.
    expect(draftsFrom([{ kind: "food", amountMinor: "300000" }], "XOF")[0]!.amount).toBe("300000");
  });

  it("empty rows are dropped and labels sent only when typed", () => {
    expect(
      draftsToInput([
        { kind: "transport", label: " ", amount: "250" },
        { kind: "food", label: "Lunch", amount: " 80 " },
        { kind: "risk", label: "x", amount: "" },
      ]),
    ).toEqual([
      { kind: "transport", amount: "250" },
      { kind: "food", label: "Lunch", amount: "80" },
    ]);
  });
});

function Harness({ start = [] as AllowanceDraft[], errors = {} }) {
  const [rows, setRows] = useState(start);
  return (
    <>
      <AllowancesEditor value={rows} onChange={setRows} currency="SLE" errors={errors} />
      <output data-testid="rows">{JSON.stringify(rows)}</output>
    </>
  );
}

describe("allowances editor", () => {
  afterEach(cleanup);

  it("adds, edits and removes rows", () => {
    render(wrap(<Harness />));
    fireEvent.click(screen.getByRole("button", { name: /add an allowance/i }));
    fireEvent.change(screen.getByLabelText(/amount per month/i), { target: { value: "250" } });
    fireEvent.change(screen.getByLabelText(/^kind/i), { target: { value: "risk" } });
    expect(JSON.parse(screen.getByTestId("rows").textContent!)).toEqual([
      { kind: "risk", label: "", amount: "250" },
    ]);
    fireEvent.click(screen.getByRole("button", { name: /remove this allowance/i }));
    expect(screen.getByTestId("rows").textContent).toBe("[]");
  });

  it("shows the server's message next to the right amount", () => {
    render(
      wrap(
        <Harness
          start={[{ kind: "food", label: "", amount: "abc" }]}
          errors={{ "allowances.0.amount": "Type the amount as a number, like 3000" }}
        />,
      ),
    );
    expect(screen.getByText(/type the amount as a number/i)).toBeTruthy();
  });

  it("lists allowances under a salary", () => {
    render(
      wrap(
        <AllowancesLine
          rows={[
            { kind: "transport", amountMinor: "25000" },
            { kind: "other", label: "Night", amountMinor: "5000" },
          ]}
          currency="USD"
          locale="en"
        />,
      ),
    );
    expect(screen.getByText(/plus allowances: transport .*250\.00 · night .*50\.00/i)).toBeTruthy();
  });
});
