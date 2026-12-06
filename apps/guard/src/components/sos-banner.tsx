import { HeartHandshake, Hourglass } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import type { SosState } from "../lib/alerts";
import { useTokens } from "../theme";

/**
 * After an SOS (Phase 7): "Help is coming — Aminata saw your SOS" once the office presses "I'm on it",
 * otherwise "Your SOS was sent. Waiting for an answer." Big words, colour plus an icon.
 */
export function SosBanner({ state }: { state: SosState }) {
  const { t } = useTranslation();
  const tokens = useTokens();
  if (!state) return null;
  const seen = state.kind === "seen";
  return (
    <View
      testID="sos-banner"
      accessibilityLiveRegion="assertive"
      className={
        seen
          ? "flex-row items-center gap-3 rounded-xl border-2 border-status-ok-border bg-status-ok-bg p-4 dark:border-status-dark-ok-border dark:bg-status-dark-ok-bg"
          : "flex-row items-center gap-3 rounded-xl border-2 border-status-danger-border bg-status-danger-bg p-4 dark:border-status-dark-danger-border dark:bg-status-dark-danger-bg"
      }
    >
      {seen ? (
        <HeartHandshake color={tokens.status.ok.fg} size={36} />
      ) : (
        <Hourglass color={tokens.status.danger.fg} size={36} />
      )}
      <View className="flex-1">
        <Text
          className={
            seen
              ? "text-2xl font-extrabold text-status-ok-fg dark:text-status-dark-ok-fg"
              : "text-2xl font-extrabold text-status-danger-fg dark:text-status-dark-danger-fg"
          }
        >
          {seen ? t("sos.helpComing") : t("sos.waiting")}
        </Text>
        {seen && state.by ? (
          <Text className="text-lg text-status-ok-fg dark:text-status-dark-ok-fg">
            {t("sos.seenBy", { name: state.by })}
          </Text>
        ) : null}
      </View>
    </View>
  );
}
