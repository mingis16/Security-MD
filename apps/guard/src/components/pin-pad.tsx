import { Delete } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { Pressable, Text, View } from "react-native";
import { feedback } from "../feedback";
import { useTokens } from "../theme";

const KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "", "0", "del"] as const;

/** Large number keypad (spec §5.2: no typing; the PIN uses a big keypad). Dots show how many digits. */
export function PinPad({
  value,
  length,
  onChange,
  masked = true,
}: {
  value: string;
  length: number;
  onChange: (v: string) => void;
  masked?: boolean;
}) {
  const { t } = useTranslation();
  const tokens = useTokens();
  return (
    <View className="gap-4">
      <View
        accessibilityLabel={`${value.length} / ${length}`}
        className="flex-row justify-center gap-3"
      >
        {Array.from({ length }, (_, i) => (
          <View
            key={i}
            className={`h-12 w-10 items-center justify-center rounded-lg border-2 ${i < value.length ? "border-navy-700 bg-navy-50 dark:border-navy-400 dark:bg-slate-800" : "border-slate-300 dark:border-slate-700"}`}
          >
            <Text className="text-2xl font-bold text-slate-900 dark:text-slate-50">
              {i < value.length ? (masked ? "●" : value[i]) : ""}
            </Text>
          </View>
        ))}
      </View>
      <View className="flex-row flex-wrap justify-between gap-y-3">
        {KEYS.map((k, i) =>
          k === "" ? (
            <View key={i} className="h-16 w-[31%]" />
          ) : (
            <Pressable
              key={i}
              testID={`key-${k}`}
              accessibilityRole="button"
              accessibilityLabel={k === "del" ? t("common.delete") : k}
              onPressIn={() => feedback.tap()}
              onPress={() => {
                if (k === "del") onChange(value.slice(0, -1));
                else if (value.length < length) onChange(value + k);
              }}
              className="h-16 w-[31%] items-center justify-center rounded-xl bg-white active:bg-slate-200 dark:bg-slate-800 dark:active:bg-slate-700"
            >
              {k === "del" ? (
                <Delete color={tokens.surface.foreground} size={30} />
              ) : (
                <Text className="text-3xl font-bold text-slate-900 dark:text-slate-50">{k}</Text>
              )}
            </Pressable>
          ),
        )}
      </View>
    </View>
  );
}
