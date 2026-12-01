import { render, screen } from "@testing-library/react";
import { Plus } from "lucide-react";
import { describe, expect, it } from "vitest";
import { Button } from "@/components/ui/button";
import { StatusChip } from "@/components/ui/status-chip";
import { dailyWagePreview } from "@/app/dev/ui/ui-kit";

describe("admin UI kit", () => {
  it("StatusChip pairs colour with an icon and a word", () => {
    const { container } = render(<StatusChip status="danger" label="Absent" />);
    expect(screen.getByText("Absent")).toBeTruthy();
    expect(container.querySelector("svg")).not.toBeNull();
    expect(container.querySelector("[data-status='danger']")).not.toBeNull();
  });

  it("each status uses a different icon shape (readable without colour)", () => {
    const shapes = (["ok", "warn", "danger", "idle"] as const).map((s) => {
      const { container } = render(<StatusChip status={s} label={s} />);
      return container.querySelector("svg")?.getAttribute("class");
    });
    expect(new Set(shapes).size).toBe(4);
  });

  it("Button shows its icon and is disabled while loading", () => {
    render(
      <Button icon={Plus} loading>
        Saving
      </Button>,
    );
    const btn = screen.getByRole("button", { name: "Saving" });
    expect(btn).toHaveProperty("disabled", true);
    expect(btn.getAttribute("aria-busy")).toBe("true");
  });
});

describe("daily wage preview (§11.1)", () => {
  it.each([
    ["3000", /SLE\s?100\.00/],
    ["3,000", /SLE\s?100\.00/],
    ["2900", /SLE\s?96\.67/], // 96.666… → 96.67 (half-up)
    ["1", /SLE\s?0\.03/], // 0.0333… → 0.03
  ])("%s → %s", (input, expected) => {
    expect(dailyWagePreview(input)?.daily).toMatch(expected);
  });

  it.each(["", "abc", "0", "-5", "1.234"])("rejects %j", (input) => {
    expect(dailyWagePreview(input)).toBeNull();
  });
});
