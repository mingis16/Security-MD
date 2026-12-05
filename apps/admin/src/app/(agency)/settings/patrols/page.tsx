"use client";

import { Footprints, QrCode } from "lucide-react";
import { useTranslations } from "next-intl";
import { ChoiceCard } from "@/components/company/company-forms";
import { SettingsEditor } from "@/components/company/settings-editor";
import { Field, Input } from "@/components/ui/field";

function Num({
  id,
  value,
  onChange,
  min,
  max,
}: {
  id: string;
  value: number;
  onChange: (n: number) => void;
  min: number;
  max: number;
}) {
  return (
    <Input
      id={id}
      type="number"
      inputMode="numeric"
      min={min}
      max={max}
      value={Number.isFinite(value) ? value : ""}
      onChange={(e) => onChange(Math.trunc(Number(e.target.value)))}
      className="w-28 text-right tabular-nums"
    />
  );
}

/** Settings → Patrols (spec §10.1): the company default; sites and posts can override it from Phase 2. */
export default function PatrolSettingsPage() {
  const t = useTranslations();
  const f = useTranslations("settings.patrolForm");
  const min = t("common.unitMin");
  return (
    <SettingsEditor
      title={t("settings.patrols")}
      description={t("settings.patrolsBody")}
      pick={(s) => s.patrols}
      merge={(s, patrols) => ({ ...s, patrols })}
    >
      {(p, set) => (
        <div className="flex flex-col gap-5">
          <label className="flex items-center gap-3 text-base font-semibold">
            <input
              type="checkbox"
              className="size-6"
              checked={p.enabled}
              onChange={(e) => set({ ...p, enabled: e.target.checked })}
            />
            {f("enabled")}
          </label>
          <div className="grid gap-5 sm:grid-cols-3">
            <Field label={`${f("interval")} (${min})`}>
              {({ inputId }) => (
                <Num
                  id={inputId}
                  min={15}
                  max={120}
                  value={p.intervalMinutes}
                  onChange={(n) => set({ ...p, intervalMinutes: n })}
                />
              )}
            </Field>
            <Field label={`${f("early")} (${min})`} help={f("earlyHelp")}>
              {({ inputId }) => (
                <Num
                  id={inputId}
                  min={0}
                  max={15}
                  value={p.earlyWindowMinutes}
                  onChange={(n) => set({ ...p, earlyWindowMinutes: n })}
                />
              )}
            </Field>
            <Field label={`${f("grace")} (${min})`} help={f("graceHelp")}>
              {({ inputId }) => (
                <Num
                  id={inputId}
                  min={0}
                  max={30}
                  value={p.graceMinutes}
                  onChange={(n) => set({ ...p, graceMinutes: n })}
                />
              )}
            </Field>
          </div>
          {p.earlyWindowMinutes + p.graceMinutes >= p.intervalMinutes ? (
            <p role="alert" className="text-sm font-medium text-status-danger-fg">
              ⚠ {f("rule")}
            </p>
          ) : null}
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-2 text-sm font-semibold">{f("mode")}</legend>
            <div className="flex flex-col gap-2" role="radiogroup">
              <ChoiceCard
                icon={Footprints}
                title={f("tick")}
                recommended
                selected={p.mode === "tick"}
                onSelect={() => set({ ...p, mode: "tick" })}
              />
              <ChoiceCard
                icon={QrCode}
                title={f("checkpoints")}
                selected={p.mode === "checkpoints"}
                onSelect={() => set({ ...p, mode: "checkpoints" })}
              />
            </div>
          </fieldset>
          <Field label={f("alertAfter")}>
            {({ inputId }) => (
              <Num
                id={inputId}
                min={1}
                max={5}
                value={p.alertAfterMissed}
                onChange={(n) => set({ ...p, alertAfterMissed: n })}
              />
            )}
          </Field>
          <Field label={f("note")}>
            {({ inputId }) => (
              <select
                id={inputId}
                value={p.note}
                onChange={(e) => set({ ...p, note: e.target.value as typeof p.note })}
                className="h-11 rounded-md border border-input bg-card px-3"
              >
                <option value="optional">{f("note_optional")}</option>
                <option value="required_on_issue">{f("note_required_on_issue")}</option>
              </select>
            )}
          </Field>
          <label className="flex items-center gap-3 text-base">
            <input
              type="checkbox"
              className="size-6"
              checked={p.lowMovementCheck}
              onChange={(e) => set({ ...p, lowMovementCheck: e.target.checked })}
            />
            {f("lowMovement")}
          </label>
          {p.lowMovementCheck ? (
            <Field label={f("lowMovementMeters")}>
              {({ inputId }) => (
                <Num
                  id={inputId}
                  min={10}
                  max={500}
                  value={p.lowMovementMeters}
                  onChange={(n) => set({ ...p, lowMovementMeters: n })}
                />
              )}
            </Field>
          ) : null}
          <label className="flex items-center gap-3 text-base">
            <input
              type="checkbox"
              className="size-6"
              checked={p.photoNotes}
              onChange={(e) => set({ ...p, photoNotes: e.target.checked })}
            />
            {f("photoNotes")}
          </label>
          <label className="flex items-center gap-3 text-base">
            <input
              type="checkbox"
              className="size-6"
              checked={p.voiceNotes}
              onChange={(e) => set({ ...p, voiceNotes: e.target.checked })}
            />
            {f("voiceNotes")}
          </label>
        </div>
      )}
    </SettingsEditor>
  );
}
