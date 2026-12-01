import * as Speech from "expo-speech";
import { Volume2 } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { Pressable } from "react-native";
import { feedback } from "../feedback";
import { useTokens } from "../theme";

/**
 * 🔊 on every screen (§5.2). Uses the device voice via expo-speech. Languages without a device voice
 * (e.g. Krio) will play bundled recorded clips instead — added in Phase 3.
 */
export function ReadAloudButton({ text }: { text: string }) {
  const { t, i18n } = useTranslation();
  const tokens = useTokens();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("actions.readAloud")}
      onPress={() => {
        feedback.tap();
        Speech.stop();
        Speech.speak(text, { language: i18n.language, rate: 0.9 });
      }}
      hitSlop={8}
      className="h-14 w-14 items-center justify-center rounded-full bg-navy-50 dark:bg-slate-800"
    >
      <Volume2 color={tokens.brand.primary} size={30} strokeWidth={2.5} />
    </Pressable>
  );
}
