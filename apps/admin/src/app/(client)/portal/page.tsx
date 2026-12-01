import { Building2 } from "lucide-react";
import { getTranslations } from "next-intl/server";
import { ShellPlaceholder } from "@/components/shell-placeholder";

export const metadata = { title: "Client portal" };

/** Client portal route group (§12.3) — read-only views arrive in Phase 8. */
export default async function ClientPortalPage() {
  const t = await getTranslations("shells");
  return <ShellPlaceholder icon={Building2} title={t("clientTitle")} body={t("clientBody")} />;
}
