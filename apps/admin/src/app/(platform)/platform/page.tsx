import { Globe } from "lucide-react";
import { getTranslations } from "next-intl/server";
import { ShellPlaceholder } from "@/components/shell-placeholder";

export const metadata = { title: "Platform console" };

/** Platform console route group (§12.4) — tenants/plans/billing arrive in Phases 1 and 9. */
export default async function PlatformPage() {
  const t = await getTranslations("shells");
  return <ShellPlaceholder icon={Globe} title={t("platformTitle")} body={t("platformBody")} />;
}
