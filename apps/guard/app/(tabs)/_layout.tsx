import { Redirect, Tabs } from "expo-router";
import { CalendarDays, CircleHelp, House, Wallet } from "lucide-react-native";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { startSync } from "@/lib/services";
import { useApp } from "@/lib/store";
import { useTokens } from "@/theme";

/** The 4 big icon tabs (spec §5.2): Home, My Shifts, My Pay, Help. */
export default function TabsLayout() {
  const { t } = useTranslation();
  const tokens = useTokens();
  const unlocked = useApp((s) => s.unlocked);
  useEffect(() => {
    if (unlocked) startSync();
  }, [unlocked]);
  if (!unlocked) return <Redirect href="/pin" />;
  const icon =
    (Icon: typeof House) =>
    ({ color }: { color: unknown }) => <Icon color={String(color)} size={30} strokeWidth={2.25} />;
  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: tokens.brand.primary,
        tabBarInactiveTintColor: tokens.surface.mutedForeground,
        tabBarStyle: { height: 80, paddingBottom: 10, paddingTop: 8 },
        tabBarLabelStyle: { fontSize: 16, fontWeight: "600" },
        lazy: true,
      }}
    >
      <Tabs.Screen name="index" options={{ title: t("tabs.home"), tabBarIcon: icon(House) }} />
      <Tabs.Screen
        name="shifts"
        options={{ title: t("tabs.shifts"), tabBarIcon: icon(CalendarDays) }}
      />
      <Tabs.Screen name="pay" options={{ title: t("tabs.pay"), tabBarIcon: icon(Wallet) }} />
      <Tabs.Screen name="help" options={{ title: t("tabs.help"), tabBarIcon: icon(CircleHelp) }} />
    </Tabs>
  );
}
