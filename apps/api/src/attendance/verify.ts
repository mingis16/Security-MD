/**
 * Verification helpers for one event (spec §9). The rules themselves — reasons, score, decision,
 * location/QR evidence, impossible travel — live in `@guardops/shared` (attendance.ts) so they are
 * unit-tested once and shared with the apps; this file adds the server-only parts (signatures).
 */
import { createPublicKey, verify as cryptoVerify, type KeyObject } from "node:crypto";
import { type StrictnessLevel, verdictFor, type Verdict } from "@guardops/shared";

export type { Verdict };

/** The verdict for a set of reasons (see `verdictFor` in shared). */
export const decide = verdictFor;

/** Strict and Maximum need a live selfie at clock-in/out (spec §9 strictness levels). */
export function selfieRequired(strictness: StrictnessLevel): boolean {
  return strictness !== "standard";
}

/** Maximum needs the post's QR poster scanned at clock-in/out (spec §9 strictness levels). */
export function qrRequired(strictness: StrictnessLevel): boolean {
  return strictness === "maximum";
}

/** Parses the device's public key (base64 SPKI DER). Only EC P-256 keys are accepted. */
export function parseDeviceKey(spkiBase64: string): KeyObject | null {
  try {
    const key = createPublicKey({
      key: Buffer.from(spkiBase64, "base64"),
      format: "der",
      type: "spki",
    });
    if (key.asymmetricKeyType !== "ec") return null;
    if (key.asymmetricKeyDetails?.namedCurve !== "prime256v1") return null;
    return key;
  } catch {
    return null;
  }
}

/** ECDSA P-256 / SHA-256 over the exact UTF-8 bytes of the payload; DER signature (spec §9.3). */
export function signatureValid(key: KeyObject, payload: string, signatureBase64: string): boolean {
  try {
    const sig = Buffer.from(signatureBase64, "base64");
    if (sig.length < 8 || sig.length > 80) return false;
    return cryptoVerify("sha256", Buffer.from(payload, "utf8"), key, sig);
  } catch {
    return false;
  }
}
