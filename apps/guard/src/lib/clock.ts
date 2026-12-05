import type { DeviceClock } from "@guardops/shared";
import type { Kv } from "./outbox";

/**
 * The phone's own copy of the time anchor (spec §9.5): after each sync it remembers
 * "server time S when the monotonic clock read E in boot B". Used only for what the screen shows
 * (countdowns) — the server always works out the real time itself.
 */
export interface LocalAnchor {
  serverTime: number;
  bootId: string;
  elapsedMs: number;
}

const KEY = "time.anchor";

export async function saveAnchor(kv: Kv, a: LocalAnchor): Promise<void> {
  await kv.set(KEY, JSON.stringify(a));
}

export async function loadAnchor(kv: Kv): Promise<LocalAnchor | null> {
  const raw = await kv.get(KEY);
  return raw ? (JSON.parse(raw) as LocalAnchor) : null;
}

/** Best guess of "now" for display: anchor-based if the phone hasn't restarted, else the phone clock. */
export function displayNow(
  anchor: LocalAnchor | null,
  clock: DeviceClock,
  phoneNow: number,
): number {
  if (anchor && anchor.bootId === clock.bootId && clock.elapsedMs >= anchor.elapsedMs) {
    return anchor.serverTime + (clock.elapsedMs - anchor.elapsedMs);
  }
  return phoneNow;
}
