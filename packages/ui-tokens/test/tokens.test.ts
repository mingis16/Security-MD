import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildTokensCss,
  contrastRatio,
  defaultBrand,
  spacing,
  status,
  surface,
  STATUS_KINDS,
} from "../src";

const AA_TEXT = 4.5;
const AA_LARGE = 3;

describe("design tokens", () => {
  it("spacing follows the 8-pt grid (4 px half-steps allowed)", () => {
    for (const v of Object.values(spacing)) expect(v % 4).toBe(0);
  });

  for (const theme of ["light", "dark"] as const) {
    describe(`${theme} theme contrast (WCAG 2.2 AA)`, () => {
      it("body text on background and card", () => {
        const s = surface[theme];
        expect(contrastRatio(s.foreground, s.background)).toBeGreaterThanOrEqual(AA_TEXT);
        expect(contrastRatio(s.foreground, s.card)).toBeGreaterThanOrEqual(AA_TEXT);
        expect(contrastRatio(s.mutedForeground, s.card)).toBeGreaterThanOrEqual(AA_TEXT);
      });

      it("primary button text", () => {
        const b = defaultBrand[theme];
        expect(contrastRatio(b.primaryForeground, b.primary)).toBeGreaterThanOrEqual(AA_TEXT);
      });

      for (const k of STATUS_KINDS) {
        it(`status "${k}": label on solid ≥ AA-large, chip text on tint ≥ AA`, () => {
          const c = status[theme][k];
          // Solid buttons/pins carry large bold labels (≥ 18 px bold) → AA-large threshold applies.
          expect(contrastRatio(c.onSolid, c.solid)).toBeGreaterThanOrEqual(AA_LARGE);
          expect(contrastRatio(c.fg, c.bg)).toBeGreaterThanOrEqual(AA_TEXT);
        });
      }
    });
  }

  it("committed tokens.css is up to date (run `pnpm tokens:build`)", () => {
    const committed = readFileSync(join(__dirname, "..", "tokens.css"), "utf8");
    expect(committed).toBe(buildTokensCss());
  });
});
