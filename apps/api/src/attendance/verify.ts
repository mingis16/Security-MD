/**
 * Verification verdict for one event (spec §9).
 *
 * STUB (Phase 3 basic checks, DECISIONS D-030): a simple rule list — hard-reject reasons give
 * "rejected"; anything ambiguous gives "flagged" (accepted provisionally, a person checks it). The
 * weighted scoring, impossible-travel check and the "Needs checking" queue arrive in Phase 4; the
 * score below is a placeholder so the column is filled consistently until then.
 */
import { createPublicKey, verify as cryptoVerify, type KeyObject } from "node:crypto";
import {
  HARD_REJECT_REASONS,
  type StrictnessLevel,
  type VerificationReason,
} from "@guardops/shared";

/** STUB weights until Phase 4 scoring. */
const PENALTY: Record<VerificationReason, number> = {
  BAD_SIGNATURE: 100,
  DEVICE_NOT_BOUND: 100,
  DEVICE_REVOKED: 100,
  MOCK_LOCATION: 100,
  OUTSIDE_BOUNDARY: 40,
  POOR_ACCURACY: 20,
  NO_LOCATION: 40,
  TIME_UNVERIFIED: 25,
  CLOCK_TAMPERED: 25,
  SELFIE_MISSING: 40,
  SELFIE_MISMATCH: 50,
  LIVENESS_FAILED: 40,
  NO_SHIFT: 30,
  OUTSIDE_SHIFT_TIME: 20,
};

export interface Verdict {
  decision: "accepted" | "flagged" | "rejected";
  score: number;
  reasons: VerificationReason[];
}

export function decide(reasons: Iterable<VerificationReason>): Verdict {
  const list = [...new Set(reasons)];
  if (list.some((r) => HARD_REJECT_REASONS.has(r))) {
    return { decision: "rejected", score: 0, reasons: list };
  }
  const score = Math.max(0, 100 - list.reduce((s, r) => s + PENALTY[r], 0));
  return { decision: list.length ? "flagged" : "accepted", score, reasons: list };
}

/** Strict and Maximum need a live selfie at clock-in/out (spec §9 strictness levels). */
export function selfieRequired(strictness: StrictnessLevel): boolean {
  return strictness !== "standard";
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
