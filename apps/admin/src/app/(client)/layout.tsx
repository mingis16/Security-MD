import { ClientFrame } from "@/components/portal/client-frame";

export default function ClientLayout({ children }: { children: React.ReactNode }) {
  return <ClientFrame>{children}</ClientFrame>;
}
