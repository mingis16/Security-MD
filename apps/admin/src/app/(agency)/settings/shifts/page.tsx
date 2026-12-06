"use client";

import { useTranslations } from "next-intl";
import { RulesForm } from "@/components/company/company-forms";
import { SettingsEditor } from "@/components/company/settings-editor";
import { TrackingForm } from "@/components/company/tracking-form";

export default function ShiftRulesPage() {
  const t = useTranslations("settings");
  return (
    <SettingsEditor
      title={t("shifts")}
      description={t("shiftsBody")}
      pick={(s) => ({
        shiftRules: s.shiftRules,
        patrols: { enabled: s.patrols.enabled, intervalMinutes: s.patrols.intervalMinutes },
        tracking: s.tracking,
      })}
      merge={(s, d) => ({
        ...s,
        shiftRules: d.shiftRules,
        patrols: { ...s.patrols, ...d.patrols },
        tracking: d.tracking,
      })}
    >
      {(draft, setDraft) => (
        <div className="flex flex-col gap-8">
          <RulesForm value={draft} onChange={(v) => setDraft({ ...draft, ...v })} />
          <hr />
          <TrackingForm
            value={draft.tracking}
            onChange={(tracking) => setDraft({ ...draft, tracking })}
          />
        </div>
      )}
    </SettingsEditor>
  );
}
