import { describe, expect, it } from "vitest";
import { currencyExponent, divRoundHalfUp, formatMoney, money, parseMoney } from "../src";

describe("money (integer minor units)", () => {
  it.each([
    [10n, 3n, 3n],
    [11n, 2n, 6n], // 5.5 → 6 (half-up)
    [-11n, 2n, -6n], // half away from zero
    [300000n, 30n, 10000n], // SLE 3,000.00 / 30 days = SLE 100.00
    [300000n, 31n, 9677n], // 9677.419… → 9677
    [300000n, 26n, 11538n], // 11538.46… → 11538
    [1n, 2n, 1n],
  ])("divRoundHalfUp(%s, %s) = %s", (n, d, expected) => {
    expect(divRoundHalfUp(n, d)).toBe(expected);
  });

  it("rejects division by zero", () => {
    expect(() => divRoundHalfUp(1n, 0n)).toThrow(RangeError);
  });

  it("knows currency exponents", () => {
    expect(currencyExponent("SLE")).toBe(2);
    expect(currencyExponent("USD")).toBe(2);
    expect(currencyExponent("JPY")).toBe(0);
  });

  it.each([
    ["3,000", "SLE", 300000n],
    ["3000.5", "SLE", 300050n],
    ["1 250.75", "USD", 125075n],
    ["0.01", "GHS", 1n],
    ["-20", "NGN", -2000n],
    ["1.234", "USD", null],
    ["abc", "USD", null],
    ["", "USD", null],
  ])("parseMoney(%j, %s) = %s", (input, cur, expected) => {
    expect(parseMoney(input, cur)).toBe(expected);
  });

  it("formats without float conversion, even for huge amounts", () => {
    expect(formatMoney(money(10000n, "SLE"), "en")).toMatch(/SLE\s?100\.00/);
    expect(formatMoney(money(-3500n, "USD"), "en")).toMatch(/-USD\s?35\.00/);
    expect(formatMoney(money(900719925474099301n, "USD"), "en")).toMatch(
      /9,007,199,254,740,993\.01/,
    );
  });

  it("validates currency codes", () => {
    expect(() => money(1n, "usd")).toThrow();
  });
});
