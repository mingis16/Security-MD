import { CalendarDays, CircleHelp, House, Wallet, type LucideIcon } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { useTokens } from "../theme";

const TABS: { key: "home" | "shifts" | "pay" | "help"; icon: LucideIcon }[] = [
  { key: "home", icon: House },
  { key: "shifts", icon: CalendarDays },
  { key: "pay", icon: Wallet },
  { key: "help", icon: CircleHelp },
];

/** Preview of the 4 big icon tabs (§5.2). The real navigator is built in Phase 3. */
export function TabBarPreview() {
  const { t } = useTranslation();
  const tokens = useTokens();
  return (
    <View className="flex-row rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
      {TABS.map(({ key, icon: Icon }, i) => {
        const active = i === 0;
        return (
          <View key={key} className="h-20 flex-1 items-center justify-center gap-1">
            <Icon
              color={active ? tokens.brand.primary : tokens.surface.mutedForeground}
              size={30}
              strokeWidth={2.25}
            />
            <Text
              className={`text-base font-semibold ${active ? "text-navy-700 dark:text-navy-400" : "text-slate-600 dark:text-slate-400"}`}
            >
              {t(`guard.tabs.${key}`)}
            </Text>
          </View>
        );
      })}
    </View>
  );
}
