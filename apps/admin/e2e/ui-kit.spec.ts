import { expect, test } from "@playwright/test";

test("UI kit renders and has no horizontal scroll", async ({ page }) => {
  await page.goto("/dev/ui");
  await expect(page.getByRole("heading", { name: "Design kit" })).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth,
  );
  expect(overflow).toBe(false);
});

test("daily wage preview updates as the salary is typed", async ({ page }) => {
  await page.goto("/dev/ui");
  await page.getByLabel("Monthly salary").fill("3000");
  await expect(page.getByText(/Daily wage: SLE\s?100\.00/)).toBeVisible();
});
