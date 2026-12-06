import * as Device from "expo-device";
import { router } from "expo-router";
import { BatteryCharging, Home, Settings } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { Linking, Text, View } from "react-native";
import { BigButton } from "@/components/big-button";
import { Screen } from "@/components/screen";
import { batteryBrand } from "@/lib/battery";

/**
 * Battery saver guide (spec §9.7): phone makers' battery savers stop the shift's location service,
 * which shows on the map as "phone not heard". Plain steps for this phone, and buttons that open the
 * right settings page where Android allows it.
 */
export default function BatteryGuideScreen() {
  const { t } = useTranslation();
  const brand = batteryBrand(Device.manufacturer, Device.brand);
  const steps = t(`battery.${brand}`, { returnObjects: true }) as unknown as string[];
  const list = Array.isArray(steps) ? steps : [];

  const openBattery = () => {
    // The "don't optimise battery" list; some phones don't have it — then the app's own settings.
    void Linking.sendIntent("android.settings.IGNORE_BATTERY_OPTIMIZATION_SETTINGS").catch(() =>
      Linking.openSettings(),
    );
  };

  return (
    <Screen
      title={t("battery.title")}
      say={(tt) => [tt("battery.why"), ...list].join(". ")}
      footer={
        <>
          <BigButton
            status="ok"
            icon={BatteryCharging}
            label={t("battery.openBattery")}
            onPress={openBattery}
          />
          <BigButton
            status="idle"
            icon={Settings}
            label={t("battery.openApp")}
            onPress={() => void Linking.openSettings()}
          />
          <BigButton
            status="idle"
            icon={Home}
            label={t("clock.back")}
            onPress={() => router.replace("/(tabs)")}
          />
        </>
      }
    >
      <Text className="text-xl leading-8 text-slate-900 dark:text-slate-50">
        {t("battery.why")}
      </Text>
      <View testID="battery-steps" className="gap-3 rounded-xl bg-white p-4 dark:bg-slate-900">
        {list.map((s, i) => (
          <View key={s} className="flex-row gap-3">
            <Text className="text-2xl font-bold text-slate-900 dark:text-slate-50">{i + 1}.</Text>
            <Text className="flex-1 text-xl leading-8 text-slate-900 dark:text-slate-50">{s}</Text>
          </View>
        ))}
      </View>
    </Screen>
  );
}
