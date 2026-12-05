import "../global.css";
import "../src/i18n";
import { router, Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect, useState } from "react";
import { ActivityIndicator, View } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import i18n from "../src/i18n";
import { kv, ready } from "../src/lib/services";
import { useApp } from "../src/lib/store";

export default function RootLayout() {
  const [booted, setBooted] = useState(false);
  const updateRequired = useApp((s) => s.updateRequired);
  const signedOut = useApp((s) => s.signedOut);

  useEffect(() => {
    void (async () => {
      await ready;
      const lang = await kv.get("lang");
      if (lang) await i18n.changeLanguage(lang);
      setBooted(true);
    })();
  }, []);

  // Force update (spec §12.1) and "session ended" can happen on any call, from any screen.
  useEffect(() => {
    if (booted && updateRequired) router.replace("/update");
  }, [booted, updateRequired]);
  useEffect(() => {
    if (booted && signedOut) router.replace("/");
  }, [booted, signedOut]);

  return (
    <SafeAreaProvider>
      <StatusBar style="auto" />
      {booted ? (
        <Stack screenOptions={{ headerShown: false, animation: "none" }} />
      ) : (
        <View className="flex-1 items-center justify-center bg-slate-50 dark:bg-slate-950">
          <ActivityIndicator size="large" />
        </View>
      )}
    </SafeAreaProvider>
  );
}
