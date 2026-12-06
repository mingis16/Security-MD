import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import i18n from "../i18n";
import type { Kv } from "./outbox";

const SENT_KEY = "push.token";

/**
 * Android notification channels (Phase 7). "sos" and "wellness" are the loudest: they must be heard in
 * a pocket. Channels are created once per install; names follow the phone's language.
 */
export async function setupChannels(): Promise<void> {
  await Notifications.setNotificationChannelAsync("default", {
    name: i18n.t("push.channelDefault"),
    importance: Notifications.AndroidImportance.HIGH,
  }).catch(() => undefined);
  await Notifications.setNotificationChannelAsync("sos", {
    name: i18n.t("push.channelSos"),
    importance: Notifications.AndroidImportance.MAX,
    vibrationPattern: [0, 600, 200, 600, 200, 600],
    bypassDnd: true,
  }).catch(() => undefined);
  await Notifications.setNotificationChannelAsync("wellness", {
    name: i18n.t("push.channelWellness"),
    importance: Notifications.AndroidImportance.MAX,
    vibrationPattern: [0, 500, 250, 500],
  }).catch(() => undefined);
}

export type PushRegistration = "sent" | "same" | "no_permission" | "stub" | "failed";

/**
 * Tells the server where to send this phone's alerts (shift changes, "help is coming", replacements).
 * Needs the EAS project id (RUNBOOK §2.1); without it this is a STUB that logs and does nothing.
 * Only sends when the token is new, so it is cheap to call on every Home visit.
 */
export async function registerPush(
  kv: Kv,
  post: (token: string) => Promise<unknown>,
): Promise<PushRegistration> {
  try {
    await setupChannels();
    let perm = await Notifications.getPermissionsAsync();
    if (!perm.granted && perm.canAskAgain) perm = await Notifications.requestPermissionsAsync();
    if (!perm.granted) return "no_permission";
    const extra = Constants.expoConfig?.extra as { eas?: { projectId?: string } } | undefined;
    const projectId = extra?.eas?.projectId;
    if (!projectId) {
      console.warn("STUB: push not registered — set EAS_PROJECT_ID (RUNBOOK §2.1)");
      return "stub";
    }
    const { data } = await Notifications.getExpoPushTokenAsync({ projectId });
    if ((await kv.get(SENT_KEY)) === data) return "same";
    await post(data);
    await kv.set(SENT_KEY, data);
    return "sent";
  } catch {
    return "failed"; // try again next time Home opens
  }
}

/** Forget the token we sent (sign-out / re-activation), so the next sign-in sends it again. */
export async function forgetPush(kv: Kv): Promise<void> {
  await kv.set(SENT_KEY, "");
}
