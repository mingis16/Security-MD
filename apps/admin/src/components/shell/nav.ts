import {
  Bell,
  CalendarDays,
  ChartColumn,
  ScanFace,
  House,
  ListChecks,
  Map,
  MapPin,
  Route,
  Settings,
  Users,
  Wallet,
  type LucideIcon,
} from "lucide-react";

export type NavKey =
  | "home"
  | "liveMap"
  | "today"
  | "alerts"
  | "patrols"
  | "staff"
  | "sites"
  | "schedule"
  | "checking"
  | "pay"
  | "reports"
  | "settings";

export interface NavItem {
  key: NavKey;
  href: string;
  icon: LucideIcon;
  /** Shown in the phone bottom bar (max 4 + menu). */
  mobile?: boolean;
}

/** Sidebar groups exactly as spec §5.3. */
export const NAV_GROUPS: {
  group: "operations" | "manage" | "moneyReports" | null;
  items: NavItem[];
}[] = [
  {
    group: "operations",
    items: [
      { key: "home", href: "/home", icon: House, mobile: true },
      { key: "liveMap", href: "/live-map", icon: Map, mobile: true },
      { key: "today", href: "/today", icon: ListChecks, mobile: true },
      { key: "alerts", href: "/alerts", icon: Bell, mobile: true },
      { key: "patrols", href: "/patrols", icon: Route },
    ],
  },
  {
    group: "manage",
    items: [
      { key: "staff", href: "/staff", icon: Users },
      { key: "sites", href: "/sites", icon: MapPin },
      { key: "schedule", href: "/schedule", icon: CalendarDays },
    ],
  },
  {
    group: "moneyReports",
    items: [
      { key: "checking", href: "/checking", icon: ScanFace },
      { key: "pay", href: "/pay", icon: Wallet },
      { key: "reports", href: "/reports", icon: ChartColumn },
    ],
  },
  { group: null, items: [{ key: "settings", href: "/settings", icon: Settings }] },
];
