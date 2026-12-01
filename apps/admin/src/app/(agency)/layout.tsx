import { AppShell } from "@/components/shell/app-shell";

export default function AgencyLayout({ children }: { children: React.ReactNode }) {
  // Alert count is wired to the Alerts module in Phase 7.
  return <AppShell alertCount={0}>{children}</AppShell>;
}
