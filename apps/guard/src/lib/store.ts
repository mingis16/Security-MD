import { useSyncExternalStore } from "react";
import type { GuardToday, PingBatchResponse } from "@guardops/shared";

/** Live tracking on this phone: on, or why not (shown on the Home screen). */
export type TrackingStatus =
  "on" | "off" | "disabled" | "needsConsent" | "needsPermission" | "notOnShift";

/** App-wide state in one tiny store (no extra library — every KB counts on low-end phones). */
export interface AppState {
  accessToken: string | null;
  /** PIN typed this session (works offline too; the token can come later). */
  unlocked: boolean;
  today: GuardToday | null;
  /** Events waiting to be sent. */
  pending: number;
  syncing: boolean;
  lastSyncAt: number | null;
  online: boolean;
  updateRequired: boolean;
  signedOut: boolean;
  tracking: TrackingStatus;
  /** A presence check the server is waiting for (Phase 6). */
  presenceCheck: PingBatchResponse["presenceCheck"];
}

let state: AppState = {
  accessToken: null,
  unlocked: false,
  today: null,
  pending: 0,
  syncing: false,
  lastSyncAt: null,
  online: true,
  updateRequired: false,
  signedOut: false,
  tracking: "notOnShift",
  presenceCheck: null,
};
const listeners = new Set<() => void>();

export const appStore = {
  get: () => state,
  set(patch: Partial<AppState>) {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  },
  subscribe(l: () => void) {
    listeners.add(l);
    return () => listeners.delete(l);
  },
};

export function useApp<T>(select: (s: AppState) => T): T {
  return useSyncExternalStore(appStore.subscribe, () => select(appStore.get()));
}
