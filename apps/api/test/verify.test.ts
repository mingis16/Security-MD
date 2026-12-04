import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  decide,
  parseDeviceKey,
  selfieRequired,
  signatureValid,
} from "../src/attendance/verify.js";

describe("verification verdict (Phase 3 STUB rules)", () => {
  it("accepts a clean event", () => {
    expect(decide([])).toEqual({ decision: "accepted", score: 100, reasons: [] });
  });

  it("flags ambiguous signals instead of locking honest guards out", () => {
    const v = decide(["POOR_ACCURACY", "TIME_UNVERIFIED"]);
    expect(v.decision).toBe("flagged");
    expect(v.score).toBe(55);
  });

  it("hard-rejects high-certainty fraud", () => {
    for (const r of [
      "BAD_SIGNATURE",
      "DEVICE_REVOKED",
      "DEVICE_NOT_BOUND",
      "MOCK_LOCATION",
    ] as const) {
      expect(decide([r, "POOR_ACCURACY"])).toMatchObject({ decision: "rejected", score: 0 });
    }
  });

  it("needs a selfie only for strict and maximum", () => {
    expect(selfieRequired("standard")).toBe(false);
    expect(selfieRequired("strict")).toBe(true);
    expect(selfieRequired("maximum")).toBe(true);
  });
});

describe("device signatures", () => {
  const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = (ec.publicKey.export({ type: "spki", format: "der" }) as Buffer).toString("base64");

  it("accepts only EC P-256 public keys", () => {
    expect(parseDeviceKey(spki)).not.toBeNull();
    const k1 = generateKeyPairSync("ec", { namedCurve: "secp256k1" }).publicKey;
    expect(
      parseDeviceKey((k1.export({ type: "spki", format: "der" }) as Buffer).toString("base64")),
    ).toBeNull();
    expect(parseDeviceKey("bm90IGEga2V5")).toBeNull();
  });

  it("checks the signature over the exact payload bytes", () => {
    const key = parseDeviceKey(spki)!;
    const payload = JSON.stringify({ v: 1, type: "CLOCK_IN", note: "Kriol: Ɔlman" });
    const sig = sign("sha256", Buffer.from(payload, "utf8"), ec.privateKey).toString("base64");
    expect(signatureValid(key, payload, sig)).toBe(true);
    expect(signatureValid(key, payload.replace("CLOCK_IN", "CLOCK_OUT"), sig)).toBe(false);
    expect(signatureValid(key, payload, "AAAA")).toBe(false);
  });
});
