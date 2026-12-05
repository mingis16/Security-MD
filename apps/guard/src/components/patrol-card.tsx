import { Check, CircleCheck, Clock, MapPin, TriangleAlert } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import type { PatrolButtonState } from "@/lib/patrol";
import { BigButton } from "./big-button";
import { ProgressRing } from "./progress-ring";

export type { PatrolButtonState };

/**
 * Home-screen patrol card (spec §10.3): progress ring, countdown, one big button with plain-words
 * states — not time yet / go back to your site / PATROL DONE / PATROL LATE / all done.
 */
export function PatrolCard({
  done,
  total,
  minutesToNext,
  state,
  onPress,
}: {
  done: number;
  total: number;
  minutesToNext: number;
  state: PatrolButtonState;
  onPress?: () => void;
}) {
  const { t } = useTranslation();
  const button = {
    notYet: {
      status: "idle",
      icon: Clock,
      label: t("patrol.notTimeYet", { minutes: minutesToNext }),
    },
    outside: { status: "idle", icon: MapPin, label: t("patrol.goBack") },
    due: { status: "ok", icon: Check, label: t("patrol.done") },
    late: { status: "warn", icon: TriangleAlert, label: t("patrol.late") },
    finished: { status: "idle", icon: CircleCheck, label: t("patrol.finishedButton") },
  } as const;
  const b = button[state];
  return (
    <View
      testID="patrol-card"
      className="gap-4 rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900"
    >
      <View className="flex-row items-center gap-4">
        <ProgressRing done={done} total={total} />
        <View className="flex-1 gap-1">
          <Text className="text-xl font-bold text-slate-900 dark:text-slate-50">
            {t("patrol.progress", { done, total })}
          </Text>
          <Text className="text-3xl font-extrabold text-slate-900 dark:text-slate-50">
            {state === "finished"
              ? t("patrol.finished")
              : state === "notYet"
                ? t("patrol.nextIn", { minutes: minutesToNext })
                : t("patrol.now")}
          </Text>
        </View>
      </View>
      <BigButton
        testID="patrol-button"
        status={b.status}
        icon={b.icon}
        label={b.label}
        onPress={onPress}
        disabled={state === "notYet" || state === "outside" || state === "finished"}
      />
    </View>
  );
}
