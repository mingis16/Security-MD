import type { GuardShiftCard } from "@guardops/shared";
import * as Notifications from "expo-notifications";
import i18n from "../i18n";
import type { Kv } from "./outbox";
import { localPatrolSlots, reminderTimes } from "./patrol";

const SCHEDULED_KEY = "patrol.reminders";

/**
 * Local reminders when each patrol round opens (spec §10.3). Scheduled on the phone, so they ring even
 * with no signal. Re-planned whenever today's shift is loaded (cancel ours, schedule the next ones).
 */
export async function planPatrolReminders(
  kv: Kv,
  card: GuardShiftCard | null,
  now = Date.now(),
): Promise<number> {
  const old = await kv.get(SCHEDULED_KEY);
  for (const id of old ? (JSON.parse(old) as string[]) : []) {
    await Notifications.cancelScheduledNotificationAsync(id).catch(() => undefined);
  }
  await kv.set(SCHEDULED_KEY, "[]");
  if (!card?.patrol || !card.clockedInAt || card.clockedOutAt) return 0;
  const perm = await Notifications.getPermissionsAsync();
  if (!perm.granted) {
    if (!perm.canAskAgain) return 0;
    if (!(await Notifications.requestPermissionsAsync()).granted) return 0;
  }
  await Notifications.setNotificationChannelAsync("patrol", {
    name: i18n.t("patrol.reminderChannel"),
    importance: Notifications.AndroidImportance.HIGH,
    vibrationPattern: [0, 400, 200, 400],
  }).catch(() => undefined);
  const local = await localPatrolSlots(kv, card.assignmentId);
  // Android limits how many alarms an app may hold; the next 12 rounds are plenty (re-planned often).
  const times = reminderTimes(card, card.patrol, now, local).slice(0, 12);
  const ids: string[] = [];
  for (const r of times) {
    ids.push(
      await Notifications.scheduleNotificationAsync({
        content: {
          title: i18n.t("patrol.reminderTitle"),
          body: i18n.t("patrol.reminderBody", { slot: r.slot }),
          data: { kind: "patrol", assignmentId: card.assignmentId, slot: r.slot },
        },
        trigger: {
          type: Notifications.SchedulableTriggerInputTypes.DATE,
          date: r.at,
          channelId: "patrol",
        },
      }),
    );
  }
  await kv.set(SCHEDULED_KEY, JSON.stringify(ids));
  return ids.length;
}

const WELLNESS_KEY = "wellness.reminder";

/**
 * One local alarm for the next "Are you safe?" check (Phase 7), on the loud "wellness" channel. Planned
 * on the phone so it rings without signal; re-planned whenever the due time changes.
 */
export async function planWellnessReminder(
  kv: Kv,
  due: { dueAt: number; answerBy: number } | null,
  now = Date.now(),
): Promise<boolean> {
  const old = await kv.get(WELLNESS_KEY);
  if (old) await Notifications.cancelScheduledNotificationAsync(old).catch(() => undefined);
  await kv.set(WELLNESS_KEY, "");
  if (!due || due.answerBy <= now) return false;
  const perm = await Notifications.getPermissionsAsync();
  if (!perm.granted) return false;
  const id = await Notifications.scheduleNotificationAsync({
    content: {
      title: i18n.t("wellness.title"),
      body: i18n.t("wellness.body"),
      data: { kind: "wellness" },
    },
    trigger: {
      type: Notifications.SchedulableTriggerInputTypes.DATE,
      date: new Date(Math.max(due.dueAt, now + 1000)),
      channelId: "wellness",
    },
  });
  await kv.set(WELLNESS_KEY, id);
  return true;
}
