import { getTranslations } from "next-intl/server";
import { LiveNumbers } from "@/components/home/live-numbers";
import { SosCard } from "@/components/home/sos-card";
import { SetupChecklist } from "@/components/setup-checklist";
import { PageHeader } from "@/components/ui/page-header";
import { StubBanner } from "@/components/stub-banner";

export const metadata = { title: "Home" };

/** Agency Home (§5.3): SOS, live numbers (Phase 6). The set-up checklist is still a STUB. */
export default async function HomePage() {
  const t = await getTranslations();
  return (
    <>
      <StubBanner />
      <PageHeader title={t("shells.agencyTitle")} description={t("shells.agencyBody")} />
      <SosCard />
      <LiveNumbers />
      <div className="mt-8 max-w-2xl">
        <SetupChecklist done={0} />
      </div>
    </>
  );
}
