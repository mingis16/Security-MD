import type { LucideIcon } from "lucide-react-native";
import { Pressable, Text, View } from "react-native";
import { feedback } from "../feedback";
import { useTokens, type StatusKind } from "../theme";
import { SOLID } from "./status-classes";

export interface BigButtonProps {
  status: StatusKind;
  icon: LucideIcon;
  /** 1–3 plain words, already translated. */
  label: string;
  /** Optional second line, e.g. "420 m away". */
  sublabel?: string;
  onPress?: () => void;
  /** "giant" = the context-aware clock button on Home (§12.1); "primary" = 64 dp full-width (§5.2). */
  size?: "giant" | "primary";
  disabled?: boolean;
  testID?: string;
}

/**
 * The guard app's main action button: icon + colour + words, full-width, ≥ 64 dp, instant visual
 * feedback (pressed state + haptic) within the 100 ms budget (§3, §5.2).
 */
export function BigButton({
  status,
  icon: Icon,
  label,
  sublabel,
  onPress,
  size = "primary",
  disabled,
  testID,
}: BigButtonProps) {
  const tokens = useTokens();
  const giant = size === "giant";
  const c = SOLID[status];
  const iconColor = tokens.status[status].onSolid;
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={sublabel ? `${label}. ${sublabel}` : label}
      accessibilityState={{ disabled: Boolean(disabled) }}
      disabled={disabled}
      onPressIn={() => !disabled && feedback.tap()}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: giant ? tokens.sizes.giantButtonHeight : tokens.sizes.minButtonHeight,
        transform: [{ scale: pressed ? 0.97 : 1 }],
        opacity: pressed ? 0.9 : 1,
      })}
      className={`w-full flex-row items-center justify-center rounded-xl px-4 ${c.bg} ${giant ? "gap-4" : "gap-3"}`}
    >
      <Icon color={iconColor} size={giant ? 44 : 28} strokeWidth={2.5} />
      <View className="shrink items-start">
        <Text className={`font-extrabold ${c.text} ${giant ? "text-4xl" : "text-xl"}`}>
          {label}
        </Text>
        {sublabel ? <Text className={`text-lg font-semibold ${c.text}`}>{sublabel}</Text> : null}
      </View>
    </Pressable>
  );
}
