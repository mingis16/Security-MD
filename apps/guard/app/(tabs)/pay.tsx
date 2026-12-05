import { Wallet } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { Screen } from "@/components/screen";
import { SosBar } from "@/components/sos-bar";
import { useTokens } from "@/theme";

/** STUB: My Pay arrives in Phase 8 (spec §11.5). The tab exists now so the layout never changes. */
export default function PayScreen() {
  const { t } = useTranslation();
  const tokens = useTokens();
  return (
    <Screen title={t("pay.title")} say={(tt) => tt("pay.soon")} footer={<SosBar />}>
      <View className="items-center gap-6 py-10">
        <Wallet color={tokens.surface.mutedForeground} size={96} />
        <Text className="text-center text-2xl text-slate-900 dark:text-slate-50">
          {t("pay.soon")}
        </Text>
      </View>
    </Screen>
  );
}
