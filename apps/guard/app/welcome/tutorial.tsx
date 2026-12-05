import { router, useLocalSearchParams } from "expo-router";
import { Camera, MapPin, Siren, WifiOff, type LucideIcon } from "lucide-react-native";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { ArrowRight } from "lucide-react-native";
import { BigButton } from "@/components/big-button";
import { Screen } from "@/components/screen";
import { kv } from "@/lib/services";
import { useTokens } from "@/theme";

const SLIDES: {
  key: "s1" | "s2" | "s3" | "s4";
  icon: LucideIcon;
  tone: "ok" | "warn" | "danger";
}[] = [
  { key: "s1", icon: MapPin, tone: "ok" },
  { key: "s2", icon: Camera, tone: "ok" },
  { key: "s3", icon: WifiOff, tone: "warn" },
  { key: "s4", icon: Siren, tone: "danger" },
];

/** 4-screen picture guide, skippable, replayable from Help (spec §5.2). */
export default function TutorialScreen() {
  const { t } = useTranslation();
  const tokens = useTokens();
  const { from } = useLocalSearchParams<{ from?: string }>();
  const [i, setI] = useState(0);
  const slide = SLIDES[i]!;
  const finish = async () => {
    await kv.set("tutorial.seen", "1");
    if (from === "help") router.back();
    else router.replace("/");
  };
  const last = i === SLIDES.length - 1;
  return (
    <Screen
      title={`${i + 1} / ${SLIDES.length}`}
      say={(tt) => tt(`tutorial.${slide.key}`)}
      scroll={false}
      footer={
        <>
          <BigButton
            status="ok"
            icon={ArrowRight}
            label={last ? t("tutorial.done") : t("tutorial.next")}
            onPress={() => (last ? void finish() : setI(i + 1))}
          />
          {!last ? (
            <BigButton
              status="idle"
              icon={ArrowRight}
              label={t("tutorial.skip")}
              onPress={() => void finish()}
            />
          ) : null}
        </>
      }
    >
      <View className="flex-1 items-center justify-center gap-8 py-8">
        <View className="h-48 w-48 items-center justify-center rounded-full bg-white dark:bg-slate-900">
          <slide.icon color={tokens.status[slide.tone].fg} size={120} strokeWidth={2} />
        </View>
        <Text className="text-center text-2xl font-semibold leading-9 text-slate-900 dark:text-slate-50">
          {t(`tutorial.${slide.key}`)}
        </Text>
      </View>
    </Screen>
  );
}
