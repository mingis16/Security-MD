import * as Speech from "expo-speech";
import type { TFunction } from "i18next";
import { Volume2 } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { Pressable } from "react-native";
import { feedback } from "../feedback";
import i18n, { HAS_DEVICE_VOICE } from "../i18n";
import { useTokens } from "../theme";

/**
 * 🔊 on every screen (§5.2). Uses the device voice via expo-speech.
 * Pass `say` (built from translation keys) so the button can fall back to English for languages with
 * no device voice. STUB (D-033): Krio reads the English words until recorded Krio clips are bundled.
 */
export function ReadAloudButton({ text, say }: { text?: string; say?: (t: TFunction) => string }) {
  const { t, i18n: inst } = useTranslation();
  const tokens = useTokens();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("actions.readAloud")}
      onPress={() => {
        feedback.tap();
        Speech.stop();
        const lang = inst.language as keyof typeof HAS_DEVICE_VOICE;
        const voiced = HAS_DEVICE_VOICE[lang] ?? true;
        const words = say ? say(voiced ? t : i18n.getFixedT("en")) : (text ?? "");
        Speech.speak(words, { language: voiced ? lang : "en", rate: 0.9 });
      }}
      hitSlop={8}
      className="h-14 w-14 items-center justify-center rounded-full bg-navy-50 dark:bg-slate-800"
    >
      <Volume2 color={tokens.brand.primary} size={30} strokeWidth={2.5} />
    </Pressable>
  );
}
