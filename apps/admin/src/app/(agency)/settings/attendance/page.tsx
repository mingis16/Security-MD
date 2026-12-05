"use client";

import { AttendanceSettings } from "@guardops/shared";
import { useTranslations } from "next-intl";
import { SettingsEditor } from "@/components/company/settings-editor";
import { Field, Input } from "@/components/ui/field";

/** Settings → Clock-ins: how long face photos are kept, random checks (Phase 4), and the office help phone. */
export default function AttendanceSettingsPage() {
  const t = useTranslations("settings");
  const f = useTranslations("settings.attendanceForm");
  return (
    <SettingsEditor
      title={t("attendance")}
      description={t("attendanceBody")}
      pick={(s) => AttendanceSettings.parse(s.attendance ?? {})}
      merge={(s, attendance) => ({ ...s, attendance })}
    >
      {(a, set) => (
        <div className="flex flex-col gap-5">
          <Field label={f("retention")} help={f("retentionHelp")}>
            {({ inputId }) => (
              <Input
                id={inputId}
                type="number"
                inputMode="numeric"
                min={7}
                max={730}
                value={Number.isFinite(a.selfieRetentionDays) ? a.selfieRetentionDays : ""}
                onChange={(e) =>
                  set({ ...a, selfieRetentionDays: Math.trunc(Number(e.target.value)) })
                }
                className="w-28 text-right tabular-nums"
              />
            )}
          </Field>
          <Field label={f("samplePercent")} help={f("samplePercentHelp")}>
            {({ inputId }) => (
              <Input
                id={inputId}
                type="number"
                inputMode="numeric"
                min={0}
                max={100}
                value={Number.isFinite(a.reviewSamplePercent) ? a.reviewSamplePercent : ""}
                onChange={(e) =>
                  set({ ...a, reviewSamplePercent: Math.trunc(Number(e.target.value)) })
                }
                className="w-28 text-right tabular-nums"
              />
            )}
          </Field>
          <Field label={f("helpPhone")} help={f("helpPhoneHelp")}>
            {({ inputId }) => (
              <Input
                id={inputId}
                type="tel"
                inputMode="tel"
                placeholder="+232 76 123456"
                value={a.helpPhone ?? ""}
                onChange={(e) => set({ ...a, helpPhone: e.target.value.trim() || null })}
                className="max-w-xs"
              />
            )}
          </Field>
        </div>
      )}
    </SettingsEditor>
  );
}
