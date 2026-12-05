import { Redirect, type Href } from "expo-router";
import { useEffect, useState } from "react";
import { ActivityIndicator, View } from "react-native";
import { loadBinding } from "../src/lib/secure";
import { kv } from "../src/lib/services";
import { appStore } from "../src/lib/store";

/**
 * Start-up gate: language → picture guide → set up this phone → PIN → home (spec §5.2 first launch).
 */
export default function Gate() {
  const [to, setTo] = useState<Href | null>(null);
  useEffect(() => {
    void (async () => {
      if (!(await kv.get("lang"))) return setTo("/welcome/language");
      if (!(await kv.get("tutorial.seen"))) return setTo("/welcome/tutorial");
      if (!(await loadBinding())) return setTo("/activate");
      if (!appStore.get().unlocked) return setTo("/pin");
      setTo("/(tabs)");
    })();
  }, []);
  if (!to) {
    return (
      <View className="flex-1 items-center justify-center bg-slate-50 dark:bg-slate-950">
        <ActivityIndicator size="large" />
      </View>
    );
  }
  return <Redirect href={to} />;
}
