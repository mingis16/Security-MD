import { router } from "expo-router";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActivityIndicator, Image, Text, View } from "react-native";
import { PinPad } from "@/components/pin-pad";
import { Screen } from "@/components/screen";
import { feedback } from "@/feedback";
import { loadBinding, type DeviceBinding } from "@/lib/secure";
import { kv } from "@/lib/services";
import { pinLogin } from "@/lib/session";
import type { GuardToday } from "@guardops/shared";

const PIN_LENGTH = 4;

/** Daily unlock with the PIN, showing the agency's logo and name (spec §5.2 white-label). */
export default function PinScreen() {
  const { t } = useTranslation();
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [binding, setBinding] = useState<DeviceBinding | null>(null);
  const [brand, setBrand] = useState<GuardToday["company"] | null>(null);

  useEffect(() => {
    void loadBinding().then(setBinding);
    void kv
      .get("today.cache")
      .then((raw) => raw && setBrand((JSON.parse(raw) as GuardToday).company));
  }, []);

  useEffect(() => {
    if (pin.length !== PIN_LENGTH || busy) return;
    setBusy(true);
    void pinLogin(pin).then((r) => {
      setBusy(false);
      setPin("");
      if (r === "ok") {
        feedback.success();
        router.replace("/(tabs)");
        return;
      }
      feedback.error();
      if (r === "replaced") router.replace("/activate");
      else
        setMsg(
          t(r === "locked" ? "pin.locked" : r === "offline" ? "common.noSignal" : "pin.wrong"),
        );
    });
  }, [pin, busy, t]);

  return (
    <Screen title={t("pin.title")} say={(tt) => tt("pin.title")}>
      <View className="items-center gap-2">
        {brand?.logoUrl ? (
          <Image
            source={{ uri: brand.logoUrl }}
            className="h-20 w-40"
            resizeMode="contain"
            accessibilityIgnoresInvertColors
          />
        ) : null}
        <Text className="text-2xl font-bold text-slate-900 dark:text-slate-50">
          {brand?.name ?? ""}
        </Text>
        <Text className="text-xl text-slate-600 dark:text-slate-400">
          {binding?.guardName ?? ""}
        </Text>
      </View>
      {msg ? (
        <Text className="text-center text-xl font-semibold text-status-danger-fg dark:text-status-dark-danger-fg">
          {msg}
        </Text>
      ) : null}
      {busy ? <ActivityIndicator size="large" /> : null}
      <PinPad
        value={pin}
        length={PIN_LENGTH}
        onChange={(v) => {
          setMsg(null);
          setPin(v);
        }}
      />
    </Screen>
  );
}
