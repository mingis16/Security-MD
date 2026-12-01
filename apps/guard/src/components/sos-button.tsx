import { Siren } from "lucide-react-native";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Animated, Easing, Pressable, Text, View } from "react-native";
import { feedback } from "../feedback";
import { useTokens } from "../theme";

const HOLD_MS = 2000;

/**
 * SOS: press and HOLD for 2 s (§12.1) so it can't fire from a pocket. A fill bar shows progress.
 * Phase 0: calls onTrigger only; sending location + alert + SMS fallback is Phase 3/7.
 */
export function SosButton({ onTrigger }: { onTrigger: () => void }) {
  const { t } = useTranslation();
  const tokens = useTokens();
  const progress = useRef(new Animated.Value(0)).current;
  const [holding, setHolding] = useState(false);

  useEffect(() => () => progress.stopAnimation(), [progress]);

  const start = () => {
    setHolding(true);
    feedback.tap();
    Animated.timing(progress, {
      toValue: 1,
      duration: HOLD_MS,
      easing: Easing.linear,
      useNativeDriver: false,
    }).start(({ finished }) => {
      setHolding(false);
      progress.setValue(0);
      if (finished) {
        feedback.success();
        onTrigger();
      }
    });
  };
  const cancel = () => progress.stopAnimation();

  return (
    <Pressable
      testID="sos-button"
      accessibilityRole="button"
      accessibilityLabel={`${t("actions.sos")}. ${t("actions.holdForSos")}`}
      onPressIn={start}
      onPressOut={cancel}
      className="h-20 w-full overflow-hidden rounded-xl bg-status-danger dark:bg-status-dark-danger"
    >
      <Animated.View
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          bottom: 0,
          backgroundColor: "rgba(0,0,0,0.25)",
          width: progress.interpolate({ inputRange: [0, 1], outputRange: ["0%", "100%"] }),
        }}
      />
      <View className="flex-1 flex-row items-center justify-center gap-3">
        <Siren color={tokens.status.danger.onSolid} size={36} strokeWidth={2.5} />
        <View>
          <Text className="text-3xl font-black text-status-danger-on dark:text-status-dark-danger-on">
            {t("actions.sos")}
          </Text>
          <Text className="text-base font-semibold text-status-danger-on dark:text-status-dark-danger-on">
            {holding ? "…" : t("actions.holdForSos")}
          </Text>
        </View>
      </View>
    </Pressable>
  );
}
