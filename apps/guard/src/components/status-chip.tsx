import {
  CircleCheck,
  CircleDashed,
  OctagonAlert,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react-native";
import { Text, View } from "react-native";
import { useTokens, type StatusKind } from "../theme";
import { SOFT } from "./status-classes";

const ICONS: Record<StatusKind, LucideIcon> = {
  ok: CircleCheck,
  warn: TriangleAlert,
  danger: OctagonAlert,
  idle: CircleDashed,
};

/** Small status pill (GPS, sync, battery). Shape + colour + word, never colour alone (§5.1). */
export function StatusChip({
  status,
  label,
  icon,
}: {
  status: StatusKind;
  label: string;
  icon?: LucideIcon;
}) {
  const tokens = useTokens();
  const Icon = icon ?? ICONS[status];
  const c = SOFT[status];
  return (
    <View
      accessibilityRole="text"
      accessibilityLabel={label}
      className={`flex-row items-center gap-1.5 self-start rounded-full border px-3 py-1.5 ${c.bg} ${c.border}`}
    >
      <Icon color={tokens.status[status].fg} size={18} strokeWidth={2.5} />
      <Text className={`text-lg font-semibold ${c.text}`}>{label}</Text>
    </View>
  );
}
