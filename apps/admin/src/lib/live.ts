"use client";

import {
  LIVE_EVENTS,
  type LiveAlertEvent,
  type LiveAlertsChanged,
  type LiveDelta,
  type LiveGuard,
  livePin,
  type PinReason,
  type UiStatus,
} from "@guardops/shared";
import { useEffect, useRef, useState } from "react";
import { io } from "socket.io-client";
import { API_URL, refreshSession } from "@/lib/api";

export type LiveStatus = "connecting" | "live" | "reconnecting" | "signedOut";

export type PinnedGuard = LiveGuard & { status: UiStatus; reason: PinReason };

/** Red first, then amber, green, grey; then by name. The list and the map's clusters use this. */
export const STATUS_ORDER: Record<UiStatus, number> = { danger: 0, warn: 1, ok: 2, idle: 3 };

export function pinGuard(g: LiveGuard, now: Date): PinnedGuard {
  const pin = livePin({
    now,
    startAt: new Date(g.startAt),
    endAt: new Date(g.endAt),
    clockedInAt: g.clockedInAt ? new Date(g.clockedInAt) : null,
    clockedOutAt: g.clockedOutAt ? new Date(g.clockedOutAt) : null,
    zone: g.zone,
    tracking: g.tracking,
    accuracyM: g.position?.accuracyM ?? null,
    accuracyThresholdM: g.accuracyThresholdM,
    sosAt: g.sosAt ? new Date(g.sosAt) : null,
  });
  return { ...g, ...pin };
}

export function sortGuards(list: PinnedGuard[]): PinnedGuard[] {
  return [...list].sort(
    (a, b) =>
      STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.guardName.localeCompare(b.guardName),
  );
}

/**
 * Applies pushed changes to the guards on the map. Returns the new map and whether a change named a
 * shift we do not know yet (a new clock-in): then the caller re-reads the snapshot.
 */
export function applyDeltas(
  guards: ReadonlyMap<string, LiveGuard>,
  deltas: readonly LiveDelta[],
): { guards: Map<string, LiveGuard>; unknown: boolean } {
  const next = new Map(guards);
  let unknown = false;
  for (const d of deltas) {
    const g = next.get(d.guardId);
    if (!g || g.assignmentId !== d.assignmentId) {
      unknown = true;
      continue;
    }
    if (d.clockedOutAt) {
      next.delete(d.guardId); // shift over: off the live map
      continue;
    }
    next.set(d.guardId, {
      ...g,
      ...(d.position && { position: d.position }),
      ...(d.zone !== undefined && { zone: d.zone }),
      ...(d.tracking !== undefined && { tracking: d.tracking }),
      ...(d.clockedInAt !== undefined && { clockedInAt: d.clockedInAt }),
      ...(d.sosAt !== undefined && { sosAt: d.sosAt }),
      // A clock-in removed by a correction: back to "not clocked in" (zone unknown).
      ...(d.clockedInAt === null && { zone: null, tracking: null }),
    });
  }
  return { guards: next, unknown };
}

/**
 * The live map's WebSocket (spec §15): WebSocket only, signed in by the session cookie. When the
 * server closes it because the sign-in expired, the session is renewed and it reconnects; after any
 * reconnect `onResync` runs so changes missed while away are re-read.
 */
export function useLiveSocket(handlers: {
  onGuards: (deltas: LiveDelta[]) => void;
  onAlert?: (a: LiveAlertEvent) => void;
  /** Phase 7: alerts were raised, escalated, acknowledged or resolved. */
  onAlerts?: (e: LiveAlertsChanged) => void;
  onResync?: () => void;
}): LiveStatus {
  const [status, setStatus] = useState<LiveStatus>("connecting");
  const h = useRef(handlers);
  h.current = handlers;

  useEffect(() => {
    let stopped = false;
    let connectedBefore = false;
    let refusals = 0;
    const s = io(API_URL, {
      transports: ["websocket"],
      withCredentials: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 10_000,
    });
    const renewAndRetry = () => {
      // Refused again right after a renewal (e.g. company archived): stop rather than loop.
      if (++refusals > 3) return setStatus("signedOut");
      void refreshSession().then((ok) => {
        if (stopped) return;
        if (ok) s.connect();
        else setStatus("signedOut");
      });
    };
    s.on("connect", () => {
      refusals = 0;
      setStatus("live");
      if (connectedBefore) h.current.onResync?.();
      connectedBefore = true;
    });
    s.on("disconnect", (reason) => {
      if (stopped) return;
      setStatus("reconnecting");
      // The server closes the socket when the sign-in expires; other drops reconnect by themselves.
      if (reason === "io server disconnect") renewAndRetry();
    });
    s.on("connect_error", (err) => {
      if (stopped) return;
      setStatus("reconnecting");
      if (/FORBIDDEN/.test(err.message)) return setStatus("signedOut"); // no live.view
      // Refused by the server (expired sign-in): no automatic retry, so renew and try again.
      if (!s.active || /UNAUTHENTICATED/.test(err.message)) renewAndRetry();
    });
    s.on(LIVE_EVENTS.guards, (list: LiveDelta[]) => h.current.onGuards(list));
    s.on(LIVE_EVENTS.alert, (a: LiveAlertEvent) => h.current.onAlert?.(a));
    s.on(LIVE_EVENTS.alerts, (e: LiveAlertsChanged) => h.current.onAlerts?.(e));
    return () => {
      stopped = true;
      s.removeAllListeners();
      s.disconnect();
    };
  }, []);

  return status;
}
