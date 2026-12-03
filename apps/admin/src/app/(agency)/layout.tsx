import { AgencyFrame } from "@/components/shell/agency-frame";

export default function AgencyLayout({ children }: { children: React.ReactNode }) {
  // Alert count is wired to the Alerts module in Phase 7.
  return <AgencyFrame>{children}</AgencyFrame>;
}
