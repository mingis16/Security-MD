import { Bell, Clock, Route, ShieldCheck, UserX } from "lucide-react";
import { getTranslations } from "next-intl/server";
import { SosCard } from "@/components/home/sos-card";
import { SetupChecklist } from "@/components/setup-checklist";
import { StatCard } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page-header";
import { StubBanner } from "@/components/stub-banner";

export const metadata = { title: "Home" };

/** Agency Home shell (§5.3). Numbers are STUB placeholders until Phases 3–6 feed real data. */
export default async function HomePage() {
  const t = await getTranslations();
  return (
    <>
      <StubBanner />
      <PageHeader title={t("shells.agencyTitle")} description={t("shells.agencyBody")} />
      <SosCard />
      <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-5">
        <StatCard icon={ShieldCheck} label={t("admin.cards.onDutyNow")} value="—" status="ok" />
        <StatCard icon={Clock} label={t("admin.cards.late")} value="—" status="warn" />
        <StatCard icon={UserX} label={t("admin.cards.absent")} value="—" status="danger" />
        <StatCard icon={Route} label={t("admin.cards.patrolsDoneToday")} value="—" status="ok" />
        <StatCard icon={Bell} label={t("admin.cards.openAlerts")} value="—" status="danger" />
      </div>
      <div className="mt-8 max-w-2xl">
        <SetupChecklist done={0} />
      </div>
    </>
  );
}
