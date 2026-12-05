import * as Location from "expo-location";
import type { EventLocation } from "@guardops/shared";

/**
 * Gets a GPS fix for clocking, waiting up to `maxWaitMs` for one at least as good as `wantAccuracyM`
 * (spec §9.1: poor accuracy ⇒ ask the guard to wait or step outside). Calls `onProgress` with each
 * better reading so the screen can show "GPS 35 m… 12 m ✓".
 */
export async function getFix(opts: {
  wantAccuracyM: number;
  maxWaitMs: number;
  onProgress?: (accuracyM: number) => void;
}): Promise<EventLocation | null> {
  let best: Location.LocationObject | null = null;
  const consider = (l: Location.LocationObject) => {
    const acc = l.coords.accuracy ?? Infinity;
    if (!best || acc < (best.coords.accuracy ?? Infinity)) {
      best = l;
      opts.onProgress?.(acc);
    }
  };
  let sub: Location.LocationSubscription | null = null;
  try {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, opts.maxWaitMs);
      void Location.watchPositionAsync(
        { accuracy: Location.Accuracy.BestForNavigation, timeInterval: 1000, distanceInterval: 0 },
        (l) => {
          consider(l);
          if ((l.coords.accuracy ?? Infinity) <= opts.wantAccuracyM) {
            clearTimeout(timer);
            resolve();
          }
        },
      ).then((s) => (sub = s));
    });
  } finally {
    (sub as Location.LocationSubscription | null)?.remove();
  }
  return best ? toEventLocation(best) : null;
}

export function toEventLocation(l: Location.LocationObject): EventLocation {
  return {
    lat: l.coords.latitude,
    lon: l.coords.longitude,
    accuracyM: Math.round((l.coords.accuracy ?? 9999) * 10) / 10,
    fixTime: Math.round(l.timestamp),
    mocked: l.mocked === true,
  };
}

/** A quick position for SOS — don't wait for a perfect fix in an emergency. */
export async function quickFix(): Promise<EventLocation | null> {
  try {
    const last = await Location.getLastKnownPositionAsync({ maxAge: 120_000 });
    const now = await Promise.race([
      Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High }),
      new Promise<null>((r) => setTimeout(() => r(null), 8000)),
    ]);
    const l = now ?? last;
    return l ? toEventLocation(l) : null;
  } catch {
    return null;
  }
}
