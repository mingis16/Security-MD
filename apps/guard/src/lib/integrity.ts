import { INTEGRITY_RECHECK_MS, type IntegrityReport, type IntegrityResult } from "@guardops/shared";
import type { Kv } from "./outbox";

export const INTEGRITY_LAST_KEY = "integrity.lastCheckedAt";

export interface IntegrityDeps {
  kv: Kv;
  now: () => number;
  /** POST /v1/me/integrity/nonce */
  getNonce: () => Promise<{ nonce: string; stub: boolean }>;
  /** Asks Google (native). Throws when Google can't answer. */
  requestToken: (nonce: string) => Promise<string>;
  /** POST /v1/me/integrity */
  report: (body: IntegrityReport) => Promise<IntegrityResult>;
}

export type IntegrityRun =
  { ran: false; why: "recent" | "offline" } | { ran: true; result: IntegrityResult | null };

/**
 * Phone safety check (spec §9.5, D-040 lenient): at setup and then about once a day when online, get a
 * one-time nonce from the server, ask Google for a Play Integrity token for it, and send the token
 * back. The phone never judges itself: only the server decodes Google's answer. If Google can't answer
 * (no Play services, iPhone, quota…), the phone says so and the server only records it.
 * Never blocks the guard: every error ends here quietly.
 */
export async function checkIntegrity(
  d: IntegrityDeps,
  opts: { force?: boolean } = {},
): Promise<IntegrityRun> {
  const last = Number((await d.kv.get(INTEGRITY_LAST_KEY)) ?? 0);
  if (!opts.force && last && d.now() - last < INTEGRITY_RECHECK_MS)
    return { ran: false, why: "recent" };
  let nonce: { nonce: string; stub: boolean };
  try {
    nonce = await d.getNonce();
  } catch {
    return { ran: false, why: "offline" }; // try again next time the app is online
  }
  // STUB server (no Google credentials yet): nothing could be judged, so don't spend Google's quota.
  if (nonce.stub) {
    await d.kv.set(INTEGRITY_LAST_KEY, String(d.now()));
    return { ran: true, result: null };
  }
  let body: IntegrityReport;
  try {
    body = { outcome: "token", nonce: nonce.nonce, token: await d.requestToken(nonce.nonce) };
  } catch (e) {
    const error = (e instanceof Error ? e.message : String(e)).slice(0, 200) || "unavailable";
    body = { outcome: "unavailable", error };
  }
  try {
    const result = await d.report(body);
    await d.kv.set(INTEGRITY_LAST_KEY, String(d.now()));
    return { ran: true, result };
  } catch {
    return { ran: false, why: "offline" };
  }
}
