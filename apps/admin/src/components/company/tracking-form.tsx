"use client";

import type { TenantSettings } from "@guardops/shared";
import { MapPinned, ScanFace } from "lucide-react";
import { useTranslations } from "next-intl";
import { NumberInput } from "@/components/company/company-forms";
import { Field } from "@/components/ui/field";
import { cn } from "@/lib/utils";

export type TrackingDraft = TenantSettings["tracking"];

const UPLOAD_CHOICES = [60, 120, 300] as const;

/**
 * Live tracking settings (spec §9.7): on/off, how often phones send, when a silent phone raises
 * "phone not heard", the on-phone warning, and random presence checks (off by default).
 */
export function TrackingForm({
  value,
  onChange,
}: {
  value: TrackingDraft;
  onChange: (v: TrackingDraft) => void;
}) {
  const t = useTranslations("tracking");
  const tc = useTranslations("common");
  const set = (patch: Partial<TrackingDraft>) => onChange({ ...value, ...patch });
  const checks = value.presenceChecks;
  const setChecks = (patch: Partial<TrackingDraft["presenceChecks"]>) =>
    set({ presenceChecks: { ...checks, ...patch } });

  return (
    <div className="flex flex-col gap-5" data-testid="tracking-form">
      <div>
        <h2 className="text-lg font-semibold">{t("title")}</h2>
        <p className="text-sm text-muted-foreground">{t("body")}</p>
      </div>
      <label className="flex items-center gap-3 text-base font-semibold">
        <input
          type="checkbox"
          className="size-6 accent-[var(--color-primary)]"
          checked={value.enabled}
          onChange={(e) => set({ enabled: e.target.checked })}
        />
        <MapPinned className="size-5" aria-hidden />
        {t("enabled")}
      </label>
      {value.enabled ? (
        <>
          <div className="flex flex-col gap-2">
            <span className="text-sm font-semibold" id="upload-label">
              {t("upload")}
            </span>
            <div className="flex flex-wrap gap-2" role="radiogroup" aria-labelledby="upload-label">
              {UPLOAD_CHOICES.map((s) => (
                <button
                  key={s}
                  type="button"
                  role="radio"
                  aria-checked={value.uploadEverySeconds === s}
                  onClick={() => set({ uploadEverySeconds: s })}
                  className={cn(
                    "h-11 rounded-md border-2 px-4 font-semibold tabular-nums",
                    value.uploadEverySeconds === s
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border hover:bg-muted",
                  )}
                >
                  {tc("minutes", { n: s / 60 })}
                </button>
              ))}
            </div>
            <p className="text-sm text-muted-foreground">{t("uploadHelp")}</p>
          </div>
          <Field label={t("lost")}>
            {({ inputId }) => (
              <NumberInput
                id={inputId}
                min={5}
                max={60}
                value={value.trackingLostMinutes}
                onChange={(n) => set({ trackingLostMinutes: n })}
                suffix={tc("unitMin")}
              />
            )}
          </Field>
          <label className="flex items-center gap-3 font-medium">
            <input
              type="checkbox"
              className="size-5 accent-[var(--color-primary)]"
              checked={value.warnGuardOutside}
              onChange={(e) => set({ warnGuardOutside: e.target.checked })}
            />
            {t("warnGuard")}
          </label>
          <div className="flex flex-col gap-3 rounded-lg border p-4">
            <label className="flex items-center gap-3 text-base font-semibold">
              <input
                type="checkbox"
                className="size-6 accent-[var(--color-primary)]"
                checked={checks.enabled}
                onChange={(e) => setChecks({ enabled: e.target.checked })}
              />
              <ScanFace className="size-5" aria-hidden />
              {t("checksOn")}
            </label>
            <p className="text-sm text-muted-foreground">{t("checksHelp")}</p>
            {checks.enabled ? (
              <div className="grid gap-5 sm:grid-cols-2">
                <Field label={t("perShift")}>
                  {({ inputId }) => (
                    <NumberInput
                      id={inputId}
                      min={1}
                      max={6}
                      value={checks.perShift}
                      onChange={(n) => setChecks({ perShift: n })}
                    />
                  )}
                </Field>
                <Field label={t("answer")}>
                  {({ inputId }) => (
                    <NumberInput
                      id={inputId}
                      min={2}
                      max={10}
                      value={checks.answerMinutes}
                      onChange={(n) => setChecks({ answerMinutes: n })}
                      suffix={tc("unitMin")}
                    />
                  )}
                </Field>
              </div>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  );
}
