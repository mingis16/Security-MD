/**
 * Spec §17: "A lint rule or test should catch float math in payroll code."
 * The ESLint rule is the main guard; this test is a belt-and-braces scan that runs even if lint is skipped.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const MONEY_DIRS = ["money", "payroll"].map((d) => join(__dirname, "..", "src", d));
const FORBIDDEN = [
  /\bparseFloat\b/,
  /\.toFixed\(/,
  /\bMath\.(round|floor|ceil)\b/,
  /(?<![\w.])\d*\.\d+(?![\w.])/,
];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}

describe("no float maths in money/payroll code", () => {
  for (const file of MONEY_DIRS.flatMap(files)) {
    it(file.split(/[\\/]src[\\/]/)[1] ?? file, () => {
      const code = readFileSync(file, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "")
        .replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""');
      for (const re of FORBIDDEN) expect(code, `matched ${re}`).not.toMatch(re);
    });
  }
});
