import {
  type GuardToday,
  type PingBatchResponse,
  TRACK_SAMPLE_MS,
  TRACKING_CONSENT_VERSION,
} from "@guardops/shared";
import * as Battery from "expo-battery";
import * as Crypto from "expo-crypto";
import * as Location from "expo-location";
import * as Network from "expo-network";
import * as Notifications from "expo-notifications";
import * as TaskManager from "expo-task-manager";
import { GuardDevice } from "../../modules/guard-device";
import i18n from "../i18n";
import { api, ApiError } from "./api";
import { APP_VERSION } from "./config";
import { loadBinding } from "./secure";
import { kv, pings } from "./services";
import { appStore, type TrackingStatus } from "./store";
import { type TrackContext, TrackingEngine } from "./tracking";

/** The background location task (runs in the shift's foreground service, even with the app closed). */
export const TRACKING_TASK = "guardops-shift-tracking";
const OUTSIDE_NOTE = "tracking-outside";
const PRESENCE_NOTE = "presence-check";
const PRESENCE_KEY = "presence.check";
const ANSWERED_KEY = "presence.answered";
const CHANNEL = "tracking";

async function channel(): Promise<void> {
  await Notifications.setNotificationChannelAsync(CHANNEL, {
    name: i18n.t("tracking.channel"),
    importance: Notifications.AndroidImportance.HIGH,
    vibrationPattern: [0, 500, 250, 500],
  }).catch(() => undefined);
}

async function notify(identifier: string, title: string, body: string, kind: string) {
  await channel();
  await Notifications.scheduleNotificationAsync({
    identifier,
    content: { title, body, data: { kind } },
    trigger: { channelId: CHANNEL },
  }).catch(() => undefined);
}

export const tracking = new TrackingEngine({
  queue: pings,
  kv,
  elapsed: () => GuardDevice.elapsedRealtime(),
  bootId: () => GuardDevice.bootId(),
  now: () => Date.now(),
  uuid: () => Crypto.randomUUID(),
  appVersion: APP_VERSION,
  deviceId: async () => (await loadBinding())?.deviceId ?? null,
  sign: (data) => GuardDevice.sign(data),
  post: (body) => api<PingBatchResponse>("POST", "/v1/me/pings", body),
  isOnline: async () => {
    const s = await Network.getNetworkStateAsync();
    return s.isConnected === true && s.isInternetReachable !== false;
  },
  battery: async () => {
    const l = await Battery.getBatteryLevelAsync().catch(() => -1);
    return l >= 0 ? Math.round(l * 100) : null;
  },
  warnOutside: async (ctx: TrackContext, on: boolean) => {
    if (!on) {
      await Notifications.dismissNotificationAsync(OUTSIDE_NOTE).catch(() => undefined);
      return;
    }
    await notify(
      OUTSIDE_NOTE,
      i18n.t("tracking.outsideTitle"),
      i18n.t("tracking.outsideBody", { site: ctx.siteName, min: ctx.graceMinutes }),
      "outside",
    );
  },
  stopService: async () => {
    if (await Location.hasStartedLocationUpdatesAsync(TRACKING_TASK).catch(() => false))
      await Location.stopLocationUpdatesAsync(TRACKING_TASK).catch(() => undefined);
    appStore.set({ tracking: "notOnShift" });
  },
  presenceCheck: async (open) => {
    // Answered on this phone but the answer is still queued: don't ask again.
    const c = open && open.id === (await kv.get(ANSWERED_KEY)) ? null : open;
    const before = appStore.get().presenceCheck;
    appStore.set({ presenceCheck: c });
    await kv.set(PRESENCE_KEY, c ? JSON.stringify(c) : "");
    if (c && c.id !== before?.id) {
      const when = new Date(c.dueBy).toLocaleTimeString(i18n.language, {
        hour: "2-digit",
        minute: "2-digit",
      });
      await notify(
        PRESENCE_NOTE,
        i18n.t("tracking.presenceTitle"),
        i18n.t("tracking.presenceBody", { time: when }),
        "presence",
      );
    }
    if (!c) await Notifications.dismissNotificationAsync(PRESENCE_NOTE).catch(() => undefined);
  },
  // A batch the server refuses for good (bad signature, wrong phone…) is dropped, never retried.
  isPermanentError: (e) =>
    e instanceof ApiError &&
    e.status >= 400 &&
    e.status < 500 &&
    ![401, 408, 429].includes(e.status),
});

// Registered when the JS starts (also in the background, when Android wakes the task).
TaskManager.defineTask<{ locations: Location.LocationObject[] }>(
  TRACKING_TASK,
  async ({ data, error }) => {
    if (error || !data?.locations?.length) return;
    await tracking.record(
      data.locations.map((l) => ({
        lat: l.coords.latitude,
        lon: l.coords.longitude,
        accuracyM: l.coords.accuracy ?? 9999,
        speed: l.coords.speed,
        timestamp: l.timestamp,
        mocked: l.mocked === true,
      })),
    );
  },
);

/** The presence check remembered from the last upload (shown when the app opens). */
export async function restorePresenceCheck(): Promise<void> {
  const raw = await kv.get(PRESENCE_KEY);
  const c = raw ? (JSON.parse(raw) as PingBatchResponse["presenceCheck"]) : null;
  appStore.set({ presenceCheck: c && Date.parse(c.dueBy) > Date.now() ? c : null });
}

/** The guard answered the presence check (the server closes it when the event arrives). */
export async function clearPresenceCheck(): Promise<void> {
  const c = appStore.get().presenceCheck;
  if (c) await kv.set(ANSWERED_KEY, c.id);
  appStore.set({ presenceCheck: null });
  await kv.set(PRESENCE_KEY, "");
  await Notifications.dismissNotificationAsync(PRESENCE_NOTE).catch(() => undefined);
}

export async function stopTracking(): Promise<void> {
  await tracking.flush().catch(() => undefined);
  await tracking.end();
}

/**
 * Starts or stops tracking to match the shift (called when Home opens and after clocking). Android
 * only lets the location service start while the app is on screen, so this runs from the UI.
 */
export async function syncTracking(
  today: GuardToday | null,
  clockedIn: boolean,
): Promise<TrackingStatus> {
  const set = (s: TrackingStatus) => {
    appStore.set({ tracking: s });
    return s;
  };
  const card = today?.current ?? null;
  try {
    if (!today || !card || !clockedIn) {
      if (await tracking.context()) await stopTracking();
      return set("notOnShift");
    }
    if (!today.tracking.enabled) {
      if (await tracking.context()) await stopTracking();
      return set("disabled");
    }
    if ((today.tracking.consentVersion ?? 0) < TRACKING_CONSENT_VERSION) return set("needsConsent");
    if (!(await Location.getForegroundPermissionsAsync()).granted) return set("needsPermission");
    const ctx: TrackContext = {
      assignmentId: card.assignmentId,
      siteName: card.site.name,
      boundary: card.site.boundary,
      bufferM: today.boundaryBufferM,
      uploadEverySeconds: today.tracking.uploadEverySeconds,
      warnOutside: today.tracking.warnOutside,
      graceMinutes: today.tracking.graceMinutes,
      endAt: Date.parse(card.endAt),
    };
    const prev = await tracking.context();
    if (prev && prev.assignmentId !== ctx.assignmentId) await stopTracking(); // an older shift
    await tracking.setContext(ctx);
    if (!(await Location.hasStartedLocationUpdatesAsync(TRACKING_TASK).catch(() => false))) {
      await Location.startLocationUpdatesAsync(TRACKING_TASK, {
        accuracy: Location.Accuracy.High,
        timeInterval: TRACK_SAMPLE_MS,
        distanceInterval: 0,
        deferredUpdatesInterval: TRACK_SAMPLE_MS,
        pausesUpdatesAutomatically: false,
        showsBackgroundLocationIndicator: true,
        foregroundService: {
          notificationTitle: i18n.t("tracking.serviceTitle"),
          notificationBody: i18n.t("tracking.serviceBody", { site: card.site.name }),
          notificationColor: "#0f172a",
          killServiceOnDestroy: false,
        },
      });
    }
    void tracking.flush();
    return set("on");
  } catch {
    return set("off"); // e.g. Android refused to start the service; tried again when Home opens
  }
}
