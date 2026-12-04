"use client";

import type { PatrolOverride } from "@guardops/shared";
import { useTranslations } from "next-intl";
import type { z } from "zod";

type Override = z.infer<typeof PatrolOverride>;
export interface ResolvedPatrol {
  settings: {
    enabled: boolean;
    intervalMinutes: number;
    graceMinutes: number;
    earlyWindowMinutes: number;
    mode: "tick" | "checkpoints";
  };
  source: Record<string, "company" | "site" | "post">;
}

/**
 * "Patrols here" — each setting either follows the level above (company → site → post) or is set
 * here. Shows where the current value comes from, in plain words.
 */
export function PatrolOverrideForm({
  value,
  onChange,
  resolved,
  level,
}: {
  value: Override | null;
  onChange: (v: Override | null) => void;
  resolved: ResolvedPatrol | null;
  level: "site" | "post";
}) {
  const t = useTranslations("patrolOverride");
  const v = value ?? {};
  const custom = Object.keys(v).length > 0;
  const set = (patch: Override) => {
    const next = { ...v, ...patch };
    for (const k of Object.keys(next) as (keyof Override)[])
      if (next[k] === undefined) delete next[k];
    onChange(Object.keys(next).length ? next : null);
  };
  const inherited = resolved?.settings;
  const from = (k: string) => t(`from.${resolved?.source[k] ?? "company"}`);

  return (
    <fieldset className="flex flex-col gap-3 rounded-md border p-4">
      <legend className="px-1 text-sm font-semibold">{t("title")}</legend>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          className="size-5"
          checked={custom}
          onChange={(e) =>
            onChange(
              e.target.checked ? { intervalMinutes: inherited?.intervalMinutes ?? 30 } : null,
            )
          }
        />
        {t(level === "site" ? "customSite" : "customPost")}
      </label>
      {!custom && inherited ? (
        <p className="text-sm text-muted-foreground">
          {inherited.enabled
            ? t("summary", { interval: inherited.intervalMinutes, grace: inherited.graceMinutes })
            : t("off")}{" "}
          · {from("intervalMinutes")}
        </p>
      ) : null}
      {custom ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              className="size-5"
              checked={v.enabled ?? inherited?.enabled ?? true}
              onChange={(e) => set({ enabled: e.target.checked })}
            />
            {t("enabled")}
          </label>
          <label className="flex flex-col gap-1 text-sm font-semibold">
            {t("interval")}
            <select
              className="h-11 rounded-md border border-input bg-card px-3 font-normal"
              value={v.intervalMinutes ?? inherited?.intervalMinutes ?? 30}
              onChange={(e) => set({ intervalMinutes: Number(e.target.value) })}
            >
              {[15, 20, 30, 45, 60, 90, 120].map((m) => (
                <option key={m} value={m}>
                  {t("everyMinutes", { m })}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-sm font-semibold">
            {t("grace")}
            <input
              type="number"
              min={0}
              max={30}
              className="h-11 rounded-md border border-input bg-card px-3 font-normal"
              value={v.graceMinutes ?? inherited?.graceMinutes ?? 10}
              onChange={(e) => set({ graceMinutes: Number(e.target.value) })}
            />
          </label>
          <label className="flex flex-col gap-1 text-sm font-semibold">
            {t("mode")}
            <select
              className="h-11 rounded-md border border-input bg-card px-3 font-normal"
              value={v.mode ?? inherited?.mode ?? "tick"}
              onChange={(e) => set({ mode: e.target.value as "tick" | "checkpoints" })}
            >
              <option value="tick">{t("modeTick")}</option>
              <option value="checkpoints">{t("modeCheckpoints")}</option>
            </select>
          </label>
        </div>
      ) : null}
    </fieldset>
  );
}
