import * as Linking from "expo-linking";
import { Download } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { Text } from "react-native";
import { BigButton } from "@/components/big-button";
import { Screen } from "@/components/screen";
import { UPDATE_URL } from "@/lib/config";

/** Force update (spec §12.1): shown when the server answers 426. */
export default function UpdateScreen() {
  const { t } = useTranslation();
  return (
    <Screen
      title={t("update.title")}
      say={(tt) => `${tt("update.title")}. ${tt("update.body")}`}
      footer={
        <BigButton
          status="ok"
          icon={Download}
          label={t("update.button")}
          onPress={() => void Linking.openURL(UPDATE_URL)}
        />
      }
    >
      <Text className="text-2xl leading-9 text-slate-900 dark:text-slate-50">
        {t("update.body")}
      </Text>
    </Screen>
  );
}
