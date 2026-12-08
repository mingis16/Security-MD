import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PrivacyCard } from "@/components/staff/privacy-card";
import { messagesByLocale } from "@/i18n/messages";

/** Phase 10: the guard's Personal data card (SPEC §16, DECISIONS D-119). */

const { FakeApiError } = vi.hoisted(() => ({
  FakeApiError: class extends Error {
    status = 409;
    fieldErrors: Record<string, string> = {};
    constructor(readonly problem: { errors?: { message: string }[] } | null) {
      super("api");
    }
  },
}));
const apiMock = vi.fn();
const downloadMock = vi.fn(async () => undefined);
vi.mock("@/lib/api", () => ({
  api: (...args: unknown[]) => apiMock(...args),
  downloadFile: (...args: unknown[]) => downloadMock(...(args as [])),
  errorText: (_e: unknown, fallback: string) => fallback,
  ApiError: FakeApiError,
}));

const wrap = (ui: React.ReactNode) => (
  <NextIntlClientProvider locale="en" messages={messagesByLocale.en} timeZone="UTC">
    {ui}
  </NextIntlClientProvider>
);

const guard = (status: "active" | "disabled") => ({
  id: "g1",
  fullName: "Fatmata Kamara",
  badgeNumber: "B-120",
  status,
});

describe("Personal data card", () => {
  beforeEach(() => {
    apiMock.mockReset();
    downloadMock.mockClear();
  });
  afterEach(cleanup);

  it("downloads the guard's data as one file", async () => {
    render(wrap(<PrivacyCard guard={guard("active")} onErased={vi.fn()} />));
    fireEvent.click(screen.getByRole("button", { name: /download data/i }));
    await waitFor(() =>
      expect(downloadMock).toHaveBeenCalledWith(
        "/v1/staff/g1/personal-data",
        "personal-data-B-120.json",
      ),
    );
  });

  it("offers erasing only once the guard is switched off", () => {
    render(wrap(<PrivacyCard guard={guard("active")} onErased={vi.fn()} />));
    expect(screen.queryByRole("button", { name: /erase data/i })).toBeNull();
    expect(screen.getByText(/switch them off first/i)).toBeTruthy();
  });

  it("needs a reason and the badge number typed again, then erases", async () => {
    const onErased = vi.fn();
    apiMock.mockResolvedValue({ erased: true });
    render(wrap(<PrivacyCard guard={guard("disabled")} onErased={onErased} />));
    fireEvent.click(screen.getByRole("button", { name: /erase data/i }));
    expect(screen.getByText(/cannot be undone/i)).toBeTruthy();
    const go = screen.getByRole("button", { name: /erase now/i }) as HTMLButtonElement;
    expect(go.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText(/^why/i), {
      target: { value: "Guard asked by letter on 2 March" },
    });
    fireEvent.change(screen.getByLabelText(/type the badge number/i), {
      target: { value: "B-12" },
    });
    expect(go.disabled).toBe(true); // wrong badge
    fireEvent.change(screen.getByLabelText(/type the badge number/i), {
      target: { value: "B-120" },
    });
    expect(go.disabled).toBe(false);
    fireEvent.click(go);
    await waitFor(() => expect(onErased).toHaveBeenCalled());
    expect(apiMock).toHaveBeenCalledWith("/v1/staff/g1/erase", {
      method: "POST",
      body: { reason: "Guard asked by letter on 2 March", confirm: "B-120" },
    });
  });

  it("shows why the server refused, in plain words", async () => {
    apiMock.mockRejectedValue(
      new FakeApiError({ errors: [{ message: "Close the pay for 2026-12 first (Money → Pay)." }] }),
    );
    render(wrap(<PrivacyCard guard={guard("disabled")} onErased={vi.fn()} />));
    fireEvent.click(screen.getByRole("button", { name: /erase data/i }));
    fireEvent.change(screen.getByLabelText(/^why/i), {
      target: { value: "Guard asked by letter on 2 March" },
    });
    fireEvent.change(screen.getByLabelText(/type the badge number/i), {
      target: { value: "B-120" },
    });
    fireEvent.click(screen.getByRole("button", { name: /erase now/i }));
    expect(await screen.findByText(/close the pay for 2026-12 first/i)).toBeTruthy();
  });
});
