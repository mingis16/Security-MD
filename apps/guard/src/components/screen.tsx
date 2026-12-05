import type { TFunction } from "i18next";
import type { ReactNode } from "react";
import { ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { ReadAloudButton } from "./read-aloud-button";

/**
 * Every guard screen: a big title, the 🔊 button (spec §5.2 "on every screen"), scrolling content,
 * and an optional footer pinned to the bottom half for one-handed use.
 */
export function Screen({
  title,
  say,
  children,
  footer,
  scroll = true,
}: {
  title: string;
  say: (t: TFunction) => string;
  children: ReactNode;
  footer?: ReactNode;
  scroll?: boolean;
}) {
  const body = <View className="gap-5 p-4">{children}</View>;
  return (
    <SafeAreaView edges={["top", "left", "right"]} className="flex-1 bg-slate-50 dark:bg-slate-950">
      <View className="flex-row items-center justify-between gap-3 px-4 pt-2">
        <Text
          accessibilityRole="header"
          className="flex-1 text-3xl font-extrabold text-slate-900 dark:text-slate-50"
        >
          {title}
        </Text>
        <ReadAloudButton say={say} />
      </View>
      {scroll ? (
        <ScrollView contentContainerClassName="pb-6">{body}</ScrollView>
      ) : (
        <View className="flex-1">{body}</View>
      )}
      {footer ? <View className="gap-3 p-4">{footer}</View> : null}
    </SafeAreaView>
  );
}
