import { Text, View } from "react-native";
import Svg, { Circle } from "react-native-svg";
import { useTokens } from "../theme";

/** Patrol progress ring "5 of 23" (§10.3). */
export function ProgressRing({
  done,
  total,
  size = 96,
}: {
  done: number;
  total: number;
  size?: number;
}) {
  const tokens = useTokens();
  const stroke = 10;
  const r = (size - stroke) / 2;
  const circumference = 2 * Math.PI * r;
  const pct = total > 0 ? Math.min(done / total, 1) : 0;
  return (
    <View style={{ width: size, height: size }} className="items-center justify-center">
      <Svg
        width={size}
        height={size}
        style={{ position: "absolute", transform: [{ rotate: "-90deg" }] }}
      >
        <Circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          stroke={tokens.surface.muted}
          strokeWidth={stroke}
          fill="none"
        />
        <Circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          stroke={tokens.status.ok.solid}
          strokeWidth={stroke}
          strokeLinecap="round"
          fill="none"
          strokeDasharray={`${circumference} ${circumference}`}
          strokeDashoffset={circumference * (1 - pct)}
        />
      </Svg>
      <Text className="text-3xl font-extrabold text-slate-900 dark:text-slate-50">{done}</Text>
      <Text className="text-base font-semibold text-slate-600 dark:text-slate-400">/ {total}</Text>
    </View>
  );
}
