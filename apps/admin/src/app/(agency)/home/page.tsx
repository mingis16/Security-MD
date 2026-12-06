import { getTranslations } from "next-intl/server";
import { LiveNumbers } from "@/components/home/live-numbers";
import { SosCard } from "@/components/home/sos-card";
import { SetupChecklist } from "@/components/setup-checklist";
import { PageHeader } from "@/components/ui/page-header";

export const metadata = { title: "Home" };

/** Agency Home (§5.3): SOS, live numbers (Phase 6), absent today and the set-up checklist (Phase 7). */
export default async function HomePage() {
  const t = await getTranslations();
  return (
    <>
      <PageHeader title={t("shells.agencyTitle")} description={t("shells.agencyBody")} />
      <SosCard />
      <LiveNumbers />
      <div className="mt-8 max-w-2xl">
        <SetupChecklist />
      </div>
    </>
  );
}
