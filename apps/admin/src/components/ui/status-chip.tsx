import type { UiStatus } from "@guardops/shared";
import {
  CircleCheck,
  CircleDashed,
  OctagonAlert,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * Fixed status meanings (§5.1): green OK · amber wait/warning · red problem · grey not yet.
 * Each status has its own icon SHAPE too, so it is readable without colour (colour-blind users).
 */
export const STATUS_ICONS: Record<UiStatus, LucideIcon> = {
  ok: CircleCheck,
  warn: TriangleAlert,
  danger: OctagonAlert,
  idle: CircleDashed,
};

const STYLES: Record<UiStatus, string> = {
  ok: "bg-status-ok-bg text-status-ok-fg border-status-ok-border",
  warn: "bg-status-warn-bg text-status-warn-fg border-status-warn-border",
  danger: "bg-status-danger-bg text-status-danger-fg border-status-danger-border",
  idle: "bg-status-idle-bg text-status-idle-fg border-status-idle-border",
};

export interface StatusChipProps {
  status: UiStatus;
  /** 1–3 plain words, already translated. */
  label: string;
  icon?: LucideIcon;
  size?: "sm" | "md";
  className?: string;
}

export function StatusChip({ status, label, icon, size = "md", className }: StatusChipProps) {
  const Icon = icon ?? STATUS_ICONS[status];
  return (
    <span
      data-status={status}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border font-semibold",
        size === "sm"
          ? "px-2 py-0.5 text-xs [&_svg]:size-3.5"
          : "px-2.5 py-1 text-sm [&_svg]:size-4",
        STYLES[status],
        className,
      )}
    >
      <Icon aria-hidden />
      {label}
    </span>
  );
}
