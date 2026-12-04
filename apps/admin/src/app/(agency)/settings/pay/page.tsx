"use client";

import { useTranslations } from "next-intl";
import { PayForm } from "@/components/company/company-forms";
import { SettingsEditor } from "@/components/company/settings-editor";
import { useSession } from "@/lib/session";

export default function PayRulesPage() {
  const t = useTranslations("settings");
  const { session } = useSession();
  return (
    <SettingsEditor
      title={t("pay")}
      description={t("payBody")}
      pick={(s) => s.pay}
      merge={(s, pay) => ({ ...s, pay })}
    >
      {(draft, setDraft) => (
        <PayForm
          value={draft}
          onChange={setDraft}
          currency={session!.company.currency}
          locale={session!.company.locale}
        />
      )}
    </SettingsEditor>
  );
}
