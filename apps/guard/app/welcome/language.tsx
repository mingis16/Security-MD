import { SUPPORTED_LANGUAGES } from "@guardops/shared";
import * as Speech from "expo-speech";
import { router, useLocalSearchParams } from "expo-router";
import { Check, Volume2 } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { Pressable, Text, View } from "react-native";
import { Screen } from "@/components/screen";
import { feedback } from "@/feedback";
import i18n from "@/i18n";
import { kv } from "@/lib/services";
import { useTokens } from "@/theme";

/** First screen: each language in its own name, with a 🔊 to hear it (spec §5.2). */
export default function LanguageScreen() {
  const { t } = useTranslation();
  const tokens = useTokens();
  const { from } = useLocalSearchParams<{ from?: string }>();
  const choose = async (code: string) => {
    feedback.success();
    await i18n.changeLanguage(code);
    await kv.set("lang", code);
    if (from === "help") router.back();
    else router.replace("/");
  };
  return (
    <Screen title={t("lang.title")} say={(tt) => tt("lang.title")}>
      {SUPPORTED_LANGUAGES.map((l) => (
        <View key={l.code} className="flex-row items-center gap-3">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={l.nativeName}
            onPress={() => void choose(l.code)}
            className="min-h-20 flex-1 flex-row items-center justify-between rounded-xl border-2 border-slate-200 bg-white px-5 dark:border-slate-700 dark:bg-slate-900"
          >
            <Text className="text-3xl font-bold text-slate-900 dark:text-slate-50">
              {l.nativeName}
            </Text>
            {i18n.language === l.code ? <Check color={tokens.status.ok.fg} size={32} /> : null}
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${t("actions.readAloud")} ${l.nativeName}`}
            onPress={() => {
              Speech.stop();
              // STUB (D-033): no device voice for Krio — the name is read with the English voice.
              Speech.speak(l.nativeName, { language: l.code === "kri" ? "en" : l.code });
            }}
            className="h-20 w-20 items-center justify-center rounded-xl bg-navy-50 dark:bg-slate-800"
          >
            <Volume2 color={tokens.brand.primary} size={32} />
          </Pressable>
        </View>
      ))}
    </Screen>
  );
}
