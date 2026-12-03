import { Check, Clock, MapPin, TriangleAlert } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { BigButton } from "./big-button";
import { ProgressRing } from "./progress-ring";

export type PatrolButtonState = "notYet" | "outside" | "due" | "late";

/**
 * Home-screen patrol card (§10.3): progress ring, countdown, one big button with four states.
 * Phase 0 renders it from props only; real slot maths arrives with packages/shared/patrol in Phase 5.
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
    due: { status: "ok", icon: Check, label: t("actions.patrolDone") },
    late: { status: "warn", icon: TriangleAlert, label: t("actions.patrolLate") },
  } as const;
  const b = button[state];
  return (
    <View className="gap-4 rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
      <View className="flex-row items-center gap-4">
        <ProgressRing done={done} total={total} />
        <View className="flex-1 gap-1">
          <Text className="text-xl font-bold text-slate-900 dark:text-slate-50">
            {t("guard.patrolProgress", { done, total })}
          </Text>
          <Text className="text-3xl font-extrabold text-slate-900 dark:text-slate-50">
            {t("guard.nextPatrolIn", { minutes: minutesToNext })}
          </Text>
        </View>
      </View>
      <BigButton
        status={b.status}
        icon={b.icon}
        label={b.label}
        onPress={onPress}
        disabled={state === "notYet" || state === "outside"}
      />
    </View>
  );
}
