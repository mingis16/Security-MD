import { ShieldCheck } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { BigButton } from "./big-button";

/** "Are you safe?" (Phase 7): one giant green button. No answer in time alerts the supervisor. */
export function WellnessCard({
  answerBy,
  onSafe,
  busy,
}: {
  answerBy: string;
  onSafe: () => void;
  busy: boolean;
}) {
  const { t } = useTranslation();
  return (
    <View
      testID="wellness-card"
      className="gap-3 rounded-xl border-2 border-status-warn-border bg-status-warn-bg p-4 dark:border-status-dark-warn-border dark:bg-status-dark-warn-bg"
    >
      <Text className="text-2xl font-extrabold text-status-warn-fg dark:text-status-dark-warn-fg">
        {t("wellness.title")}
      </Text>
      <Text className="text-xl leading-8 text-status-warn-fg dark:text-status-dark-warn-fg">
        {t("wellness.answerBy", { time: answerBy })}
      </Text>
      <BigButton
        testID="wellness-safe"
        size="giant"
        status="ok"
        icon={ShieldCheck}
        label={t("wellness.safe")}
        disabled={busy}
        onPress={onSafe}
      />
    </View>
  );
}
