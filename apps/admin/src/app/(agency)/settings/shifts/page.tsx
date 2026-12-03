"use client";

import { useTranslations } from "next-intl";
import { RulesForm } from "@/components/company/company-forms";
import { SettingsEditor } from "@/components/company/settings-editor";

export default function ShiftRulesPage() {
  const t = useTranslations("settings");
  return (
    <SettingsEditor
      title={t("shifts")}
      description={t("shiftsBody")}
      pick={(s) => ({
        shiftRules: s.shiftRules,
        patrols: { enabled: s.patrols.enabled, intervalMinutes: s.patrols.intervalMinutes },
      })}
      merge={(s, d) => ({
        ...s,
        shiftRules: d.shiftRules,
        patrols: { ...s.patrols, ...d.patrols },
      })}
    >
      {(draft, setDraft) => <RulesForm value={draft} onChange={setDraft} />}
    </SettingsEditor>
  );
}
